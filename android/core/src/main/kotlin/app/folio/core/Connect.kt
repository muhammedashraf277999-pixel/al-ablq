package app.folio.core

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URLDecoder

/** Turns what a person types ("192.168.1.20:3000", "erp.mycompany.com", "https://...") into a clean base URL, or null when it is not acceptable. Release builds pass allowHttp=false: https only. */
fun normalizeServerUrl(raw: String, allowHttp: Boolean): String? {
    var s = raw.trim().trimEnd('/'); if (s.isEmpty()) return null
    if (!s.contains("://")) {
        val local = Regex("^(localhost|\\d{1,3}(\\.\\d{1,3}){3}|[^/:]*\\.local)(:\\d+)?(/|$)").containsMatchIn(s)
        s = (if (allowHttp && local) "http://" else "https://") + s
    }
    val u = s.toHttpUrlOrNull() ?: return null
    if (u.scheme != "https" && !(allowHttp && u.scheme == "http")) return null
    val defaultPort = if (u.scheme == "https") 443 else 80
    return "${u.scheme}://${u.host}${if (u.port != defaultPort) ":${u.port}" else ""}"
}

/**
 * What a "connect" QR code may contain: `muhandes://connect?server=<url>&company=<code>` (made by Settings > Connect phone on the web) or just a server URL.
 * The code only fills in the sign-in form: it never carries a password or a session. Anything that is not an acceptable server address is refused.
 * Returns (server base URL, company code or null).
 */
fun parseConnectCode(raw: String, allowHttp: Boolean): Pair<String, String?>? {
    val s = raw.trim(); if (s.length > 600) return null
    val server: String; var company: String? = null
    if (s.startsWith("muhandes://connect?")) {
        val q = s.substringAfter('?').split('&').mapNotNull { p -> p.split('=', limit = 2).takeIf { it.size == 2 }?.let { it[0] to URLDecoder.decode(it[1], "UTF-8") } }.toMap()
        server = q["server"] ?: return null
        company = q["company"]?.trim()?.lowercase()?.takeIf { Regex("^[a-z0-9][a-z0-9-]{1,62}$").matches(it) }
    } else server = s
    return (normalizeServerUrl(server, allowHttp) ?: return null) to company
}
