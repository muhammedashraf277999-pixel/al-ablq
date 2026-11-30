package app.folio.mobile

import android.content.Context
import app.folio.core.LanGrant
import app.folio.core.LanNode
import app.folio.core.Project
import app.folio.core.TaskItem
import app.folio.core.User
import app.folio.mobile.security.SecureBox
import kotlinx.serialization.json.JsonObject
import org.json.JSONArray
import org.json.JSONObject

/** One change made while the server could not be reached. [opId] and [id] are fixed when it is made, so re-sending it can never apply it twice. [uid] keeps one person's queue from being sent under another's sign-in. */
data class OutOp(val id: String, val opId: String, val uid: String, val kind: String, val a: String, val minutes: Int, val date: String, val note: String)
data class Cache(val dashboard: JsonObject?, val projects: List<Project>, val tasks: List<TaskItem>, val user: User?)

/** What the app shows when the server is down (last data seen) and the changes waiting to be sent. Everything is encrypted with a Keystore key. */
class OfflineStore(context: Context) {
    private val box = SecureBox(context, "offline_secure")

    fun saveCache(c: Cache) {
        val o = JSONObject()
        o.put("d", c.dashboard?.toString() ?: JSONObject.NULL)
        o.put("p", JSONArray().also { a -> c.projects.forEach { a.put(JSONObject().put("i", it.id).put("c", it.code).put("n", it.name).put("s", it.status)) } })
        o.put("t", JSONArray().also { a -> c.tasks.forEach { a.put(JSONObject().put("i", it.id).put("t", it.title).put("d", it.due ?: JSONObject.NULL).put("s", it.status)) } })
        c.user?.let { o.put("u", JSONObject().put("i", it.id).put("n", it.fullName).put("e", it.email).put("o", it.isOwner)) }
        box.put("cache", o.toString())
    }

    fun loadCache(): Cache? = runCatching {
        val o = JSONObject(box.get("cache") ?: return null)
        val d = if (o.isNull("d")) null else kotlinx.serialization.json.Json.parseToJsonElement(o.getString("d")) as? JsonObject
        val p = o.getJSONArray("p").let { a -> (0 until a.length()).map { a.getJSONObject(it) }.map { Project(it.getString("i"), it.getString("c"), it.getString("n"), it.getString("s")) } }
        val t = o.getJSONArray("t").let { a -> (0 until a.length()).map { a.getJSONObject(it) }.map { TaskItem(it.getString("i"), it.getString("t"), if (it.isNull("d")) null else it.getString("d"), it.getString("s")) } }
        val u = o.optJSONObject("u")?.let { User(it.getString("i"), it.getString("n"), it.getString("e"), it.getBoolean("o")) }
        Cache(d, p, t, u)
    }.getOrNull()

    fun outbox(): List<OutOp> = runCatching {
        val a = JSONArray(box.get("outbox") ?: return emptyList())
        (0 until a.length()).map { a.getJSONObject(it) }.map { OutOp(it.getString("id"), it.getString("op"), it.getString("u"), it.getString("k"), it.getString("a"), it.getInt("m"), it.getString("d"), it.getString("n")) }
    }.getOrDefault(emptyList())

    private fun save(l: List<OutOp>) = box.put("outbox", JSONArray().also { a -> l.forEach { a.put(JSONObject().put("id", it.id).put("op", it.opId).put("u", it.uid).put("k", it.kind).put("a", it.a).put("m", it.minutes).put("d", it.date).put("n", it.note)) } }.toString())
    @Synchronized fun enqueue(op: OutOp) { save((outbox() + op).takeLast(200)) }
    @Synchronized fun remove(id: String) { save(outbox().filter { it.id != id }) }
    fun clearCache() = box.put("cache", null)

    /** Where the office computer is and the pass (valid 8 h) to use it, fetched while the cloud works so it is ready when the cloud is not. */
    fun saveLan(n: LanNode, g: LanGrant) = box.put("lan", JSONObject().put("i", n.id).put("n", n.name).put("u", n.url).put("c", n.certSha256).put("g", g.grant).put("e", g.expiresAtMs).toString())
    fun loadLan(): Pair<LanNode, LanGrant>? = runCatching { JSONObject(box.get("lan") ?: return null).let { LanNode(it.getString("i"), it.getString("n"), it.getString("u"), it.getString("c")) to LanGrant(it.getString("g"), it.getLong("e")) } }.getOrNull()
    fun clearLan() = box.put("lan", null)
}
