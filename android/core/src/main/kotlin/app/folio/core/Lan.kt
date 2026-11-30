package app.folio.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/** The office computer (Master Node) as the cloud announced it. [certSha256] is the hash of its self-signed certificate: the phone trusts that exact certificate and nothing else. */
data class LanNode(val id: String, val name: String, val url: String, val certSha256: String)
/** A cloud-signed pass (valid 8 hours) that proves to the office computer who is asking and what they may do. */
data class LanGrant(val grant: String, val expiresAtMs: Long)
data class LanTime(val id: String, val projectId: String, val userId: String?, val workDate: String, val minutes: Int)
data class LanChanges(val projects: List<Project>, val timeEntries: List<LanTime>)

fun sha256Hex(b: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }
fun pinMatches(der: ByteArray, expectedHex: String): Boolean = MessageDigest.isEqual(sha256Hex(der).toByteArray(), expectedHex.trim().lowercase().toByteArray())

/** Accepts one certificate only: the one whose SHA-256 the cloud told us. No certificate authority is involved, so an attacker on the Wi-Fi cannot present anything else. */
class PinnedCertTrustManager(private val sha256: String) : X509TrustManager {
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) { throw CertificateException("no client certificates") }
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) { if (chain.isEmpty() || !pinMatches(chain[0].encoded, sha256)) throw CertificateException("certificate does not match the pinned one") }
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

/** An HTTP client for talking to the office computer. The host name check is skipped on purpose: the pin identifies the certificate exactly, and the address is a changing private IP. */
fun pinnedClient(sha256: String, base: OkHttpClient = OkHttpClient()): OkHttpClient {
    val tm = PinnedCertTrustManager(sha256); val ctx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(tm), SecureRandom()) }
    return base.newBuilder().sslSocketFactory(ctx.socketFactory, tm).hostnameVerifier { _, _ -> true }
        .connectTimeout(4, TimeUnit.SECONDS).readTimeout(8, TimeUnit.SECONDS).callTimeout(12, TimeUnit.SECONDS).build()
}

/** Talks to the Master Node on the office network while the cloud is unreachable. Reads what the grant allows and hands over time entries, which the node forwards to the cloud once it is back. */
class LanClient(private val node: LanNode, private val grant: String, private val http: OkHttpClient = pinnedClient(node.certSha256), allowHttp: Boolean = false) {
    private val base = node.url.trimEnd('/').also { require(it.startsWith("https://") || (allowHttp && it.startsWith("http://"))) { "the office computer must be reached over https" } }
    private val lenient = Json { ignoreUnknownKeys = true }
    private val jsonType = "application/json".toMediaType()

    private suspend fun send(req: Request): JsonObject = withContext(Dispatchers.IO) {
        http.newCall(req).execute().use { r ->
            val text = r.body?.string().orEmpty()
            if (!r.isSuccessful) throw ApiException(r.code, runCatching { lenient.parseToJsonElement(text).jsonObject["error"]?.jsonObject?.get("code")?.jsonPrimitive?.content }.getOrNull() ?: "HTTP_${r.code}")
            if (text.isBlank()) JsonObject(emptyMap()) else lenient.parseToJsonElement(text).jsonObject
        }
    }

    suspend fun health(): Boolean = try { val r = send(Request.Builder().url("$base/lan/health").build()); r["ok"]?.jsonPrimitive?.booleanOrNull == true && r["revoked"]?.jsonPrimitive?.booleanOrNull != true } catch (e: IOException) { false } catch (e: ApiException) { false }

    suspend fun changes(): LanChanges {
        val c = send(Request.Builder().url("$base/lan/changes").header("Authorization", "Bearer $grant").build())["changes"]!!.jsonObject
        fun rows(k: String) = c[k]?.jsonArray.orEmpty().map { it.jsonObject }.filter { it["deletedAt"].let { d -> d == null || d is JsonNull } }
        fun JsonObject.s(k: String) = this[k]?.jsonPrimitive?.contentOrNull
        val projects = rows("projects").map { Project(it.s("id")!!, it.s("code") ?: "", it.s("name") ?: "", it.s("status") ?: "ACTIVE") }
        val time = rows("timeEntries").map { LanTime(it.s("id")!!, it.s("projectId") ?: "", it.s("userId"), (it.s("workDate") ?: "").take(10), it["minutes"]?.jsonPrimitive?.intOrNull ?: 0) }
        return LanChanges(projects, time)
    }

    /** Returns one result per operation: status QUEUED (the node holds it for the cloud) or REJECTED with an error code. */
    suspend fun sync(ops: List<JsonObject>): List<JsonObject> {
        val body = buildJsonObject { put("ops", JsonArray(ops.map { op -> buildJsonObject { put("op", op); put("grant", grant) } })) }
        val r = send(Request.Builder().url("$base/lan/sync").post(body.toString().toRequestBody(jsonType)).build())
        return r["results"]?.jsonArray.orEmpty().map { it.jsonObject }
    }
}
