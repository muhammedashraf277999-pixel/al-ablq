package app.folio.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import kotlin.test.*

class LanTest {
    private val node = { s: MockWebServer -> LanNode("n1", "HQ", s.url("/").toString().trimEnd('/'), "ab".repeat(32)) }

    @Test fun `the pin matches only the exact certificate bytes`() {
        val der = "certificate".toByteArray()
        assertTrue(pinMatches(der, sha256Hex(der))); assertTrue(pinMatches(der, sha256Hex(der).uppercase()))
        assertFalse(pinMatches("other".toByteArray(), sha256Hex(der))); assertFalse(pinMatches(der, ""))
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", sha256Hex("abc".toByteArray()))
    }

    @Test fun `refuses a plain http office address unless allowed`() {
        assertFailsWith<IllegalArgumentException> { LanClient(LanNode("n", "x", "http://192.168.1.5:8443", "00".repeat(32)), "g") }
        LanClient(LanNode("n", "x", "https://192.168.1.5:8443", "00".repeat(32)), "g")
    }

    @Test fun `health is true only for a live node that is not revoked`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody("""{"ok":true,"node":"HQ","revoked":false}""")); enqueue(MockResponse().setBody("""{"ok":true,"node":"HQ","revoked":true}""")); enqueue(MockResponse().setResponseCode(500)); start() }
        val c = LanClient(node(s), "G", allowHttp = true)
        assertTrue(c.health()); assertFalse(c.health()); assertFalse(c.health()); s.shutdown()
    }

    @Test fun `changes sends the grant and reads projects and everyone's time entries, skipping deleted rows`() = runBlocking {
        val body = """{"changes":{"clients":[],"projects":[{"id":"p1","code":"P-1","name":"Tower","status":"ACTIVE","deletedAt":null},{"id":"p2","deletedAt":"2026-01-01"}],
            "timeEntries":[{"id":"t1","projectId":"p1","userId":"u1","workDate":"2026-11-30","minutes":90,"deletedAt":null,"pending":true}],"expenses":[]}}"""
        val s = MockWebServer().apply { enqueue(MockResponse().setBody(body)); start() }
        val r = LanClient(node(s), "GRANT1", allowHttp = true).changes()
        assertEquals("Bearer GRANT1", s.takeRequest().getHeader("Authorization"))
        assertEquals(listOf("Tower"), r.projects.map { it.name }); assertEquals(LanTime("t1", "p1", "u1", "2026-11-30", 90), r.timeEntries.single()); s.shutdown()
    }

    @Test fun `a refused grant surfaces as an api error and sync wraps every op with the grant`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"code":"UNAUTHORIZED"}}""")); enqueue(MockResponse().setBody("""{"results":[{"opId":"o1","status":"QUEUED"}]}""")); start() }
        val c = LanClient(node(s), "G", allowHttp = true)
        assertEquals("UNAUTHORIZED", assertFailsWith<ApiException> { c.changes() }.code); s.takeRequest()
        val res = c.sync(listOf(buildJsonObject { put("opId", "o1"); put("entity", "time_entry") })); assertEquals("QUEUED", res.single()["status"]!!.jsonPrimitive.content)
        val sent = s.takeRequest().body.readUtf8(); assertTrue("\"grant\":\"G\"" in sent && "\"opId\":\"o1\"" in sent, sent); s.shutdown()
    }

    @Test fun `the api reads office nodes and a grant with its expiry`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody("""{"nodes":[{"id":"n1","name":"HQ","url":"https://192.168.1.5:8443","certSha256":"${"cd".repeat(32)}"}]}""")); enqueue(MockResponse().setBody("""{"grant":"JWT","expiresAt":"2026-11-30T20:00:00.000Z","publicKey":{}}""")); start() }
        val api = FolioApi(s.url("/").toString(), MemoryTokenStore(Tokens("A", "R", Long.MAX_VALUE)), allowInsecure = true)
        assertEquals("https://192.168.1.5:8443", api.lanNodes().single().url); val g = api.lanGrant("n1"); assertEquals("JWT", g.grant); assertEquals(1796068800000L, g.expiresAtMs); s.shutdown()
    }
}
