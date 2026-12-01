package app.folio.core

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.*

class FolioApiTest {
    private val loginOk = """{"user":{"id":"u1","fullName":"Sam","email":"s@x.test","isOwner":false},"scope":"full","accessToken":"A1","refreshToken":"R1","expiresIn":900}"""
    private fun api(s: MockWebServer, store: TokenStore = MemoryTokenStore()) = FolioApi(s.url("/").toString(), store, allowInsecure = true, deviceName = "Pixel 8")

    @Test fun `refuses plain http unless explicitly allowed`() {
        assertFailsWith<IllegalArgumentException> { FolioApi("http://example.com", MemoryTokenStore()) }
        FolioApi("https://example.com", MemoryTokenStore())
    }

    @Test fun `login sends the mobile marker, stores tokens and later calls carry the bearer`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody(loginOk)); enqueue(MockResponse().setBody("""{"tasks":[]}""")); start() }
        val store = MemoryTokenStore(); val a = api(s, store)
        val r = a.login(" Acme ", "S@X.test", "pw", totp = "123456"); assertEquals("Sam", r.user.fullName); assertEquals("R1", store.load()!!.refresh)
        val login = s.takeRequest(); assertEquals("/api/auth/login", login.path)
        val sent = login.body.readUtf8(); assertTrue("\"client\":\"mobile\"" in sent && "\"tenant\":\"acme\"" in sent && "\"email\":\"s@x.test\"" in sent, sent)
        a.tasks(); assertEquals("Bearer A1", s.takeRequest().getHeader("Authorization")); s.shutdown()
    }

    @Test fun `the trusted-device token is stored after sign-in and sent next time so the code is asked once`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody(loginOk.replace("\"expiresIn\":900", "\"expiresIn\":900,\"deviceToken\":\"D1\""))); enqueue(MockResponse().setBody("{}")); enqueue(MockResponse().setBody(loginOk)); start() }
        val store = MemoryTokenStore(); val a = api(s, store)
        a.login("acme", "s@x.test", "pw", totp = "123456"); assertEquals("D1", store.loadDevice()); assertFalse("deviceToken" in s.takeRequest().body.readUtf8())
        a.logout(); s.takeRequest(); assertEquals("D1", store.loadDevice())   // signing out does not forget the phone
        a.login("acme", "s@x.test", "pw"); assertTrue("\"deviceToken\":\"D1\"" in s.takeRequest().body.readUtf8()); s.shutdown()
    }

    @Test fun `fingerprint sign-in asks for a challenge, sends only the signature and stores the tokens`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody("{\"cid\":\"C1\",\"challenge\":\"CH\"}")); enqueue(MockResponse().setBody(loginOk)); start() }
        val store = MemoryTokenStore(); val a = api(s, store)
        assertEquals("C1" to "CH", a.deviceKeyChallenge(" Acme ", "KEY123456789012345"))
        val c = s.takeRequest(); assertEquals("/api/auth/device-key/challenge", c.path); assertTrue("\"tenant\":\"acme\"" in c.body.readUtf8())
        val r = a.deviceKeyLogin("C1", "KEY123456789012345", "SIG"); assertEquals("Sam", r.user.fullName); assertEquals("R1", store.load()!!.refresh)
        val l = s.takeRequest(); assertEquals("/api/auth/device-key/login", l.path); val body = l.body.readUtf8(); assertTrue("\"signature\":\"SIG\"" in body && "password" !in body, body); s.shutdown()
    }

    @Test fun `a 401 triggers one refresh and a retry with the new token`() = runBlocking {
        val seen = mutableListOf<String>()
        val s = MockWebServer().apply { dispatcher = object : Dispatcher() { override fun dispatch(r: RecordedRequest): MockResponse { seen += "${r.path}|${r.getHeader("Authorization")}"
            return when (r.path) { "/api/tasks" -> if (r.getHeader("Authorization") == "Bearer A2") MockResponse().setBody("""{"tasks":[{"id":"t1","title":"Draw","dueOn":null,"status":"OPEN"}]}""") else MockResponse().setResponseCode(401).setBody("""{"error":{"code":"UNAUTHORIZED"}}""")
                "/api/auth/refresh" -> MockResponse().setBody("""{"accessToken":"A2","refreshToken":"R2","expiresIn":900,"scope":"full"}""") else -> MockResponse().setResponseCode(404) } } }; start() }
        val store = MemoryTokenStore(Tokens("A1", "R1", 0)); val t = api(s, store).tasks()
        assertEquals("Draw", t.single().title); assertEquals("R2", store.load()!!.refresh); assertEquals(1, seen.count { it.startsWith("/api/auth/refresh") }); s.shutdown()
    }

    @Test fun `parallel calls share one refresh so the rotated token is never reused`() = runBlocking {
        val refreshes = AtomicInteger()
        val s = MockWebServer().apply { dispatcher = object : Dispatcher() { override fun dispatch(r: RecordedRequest): MockResponse = when (r.path) {
            "/api/tasks" -> if (r.getHeader("Authorization") == "Bearer A2") MockResponse().setBody("""{"tasks":[]}""") else MockResponse().setResponseCode(401).setBody("""{"error":{"code":"UNAUTHORIZED"}}""")
            "/api/auth/refresh" -> { refreshes.incrementAndGet(); Thread.sleep(150); MockResponse().setBody("""{"accessToken":"A2","refreshToken":"R2","expiresIn":900,"scope":"full"}""") }
            else -> MockResponse().setResponseCode(404) } }; start() }
        val a = api(s, MemoryTokenStore(Tokens("A1", "R1", 0)))
        (1..6).map { async { a.tasks() } }.awaitAll(); assertEquals(1, refreshes.get()); s.shutdown()
    }

    @Test fun `a dead refresh token wipes the session`() = runBlocking {
        val s = MockWebServer().apply { dispatcher = object : Dispatcher() { override fun dispatch(r: RecordedRequest) = MockResponse().setResponseCode(401).setBody("""{"error":{"code":"UNAUTHORIZED"}}""") }; start() }
        val store = MemoryTokenStore(Tokens("A1", "R1", 0)); assertFailsWith<SessionExpiredException> { api(s, store).tasks() }; assertNull(store.load()); s.shutdown()
    }

    @Test fun `wrong password is an ApiException with the server code and does not try to refresh`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"code":"INVALID_CREDENTIALS"}}""")); start() }
        val e = assertFailsWith<ApiException> { api(s).login("acme", "a@b.co", "bad") }; assertEquals("INVALID_CREDENTIALS", e.code); assertEquals(1, s.requestCount); s.shutdown()
    }

    @Test fun `logout forgets locally even if the server is unreachable`() = runBlocking {
        val s = MockWebServer().apply { start() }; val url = s.url("/").toString(); s.shutdown()
        val store = MemoryTokenStore(Tokens("A1", "R1", 0)); FolioApi(url, store, allowInsecure = true).logout(); assertNull(store.load())
    }

    @Test fun `uuidV7 is version 7 and time ordered`() { val a = uuidV7(); Thread.sleep(2); val b = uuidV7(); assertEquals('7', a[14]); assertTrue(a < b) }

    @Test fun `logTime builds a valid create operation and surfaces a rejection`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody("""{"results":[{"status":"REJECTED","error":{"code":"PERIOD_LOCKED"}}]}""")); start() }
        val e = assertFailsWith<ApiException> { api(s, MemoryTokenStore(Tokens("A1", "R1", 0))).logTime("p1", 90, "2026-11-29", "site visit") }; assertEquals("PERIOD_LOCKED", e.code)
        val body = s.takeRequest().body.readUtf8(); assertTrue("\"entity\":\"time_entry\"" in body && "\"minutes\":90" in body && "\"workDate\":\"2026-11-29\"" in body, body); s.shutdown()
    }

    @Test fun `projects follows the server cursor and drops deleted ones`() = runBlocking {
        val s = MockWebServer().apply {
            enqueue(MockResponse().setBody("""{"hasMore":true,"next":{"projects":{"since":"2026-01-01T00:00:00.000000Z","afterId":"01a22833-6b80-78b2-a4b2-6c2032fd2fd0"}},"changes":{"projects":[{"id":"p1","code":"A","name":"One","status":"ACTIVE","deletedAt":null}]}}"""))
            enqueue(MockResponse().setBody("""{"hasMore":false,"next":{},"changes":{"projects":[{"id":"p2","code":"B","name":"Two","status":"PLANNED","deletedAt":null},{"id":"p1","deletedAt":"2026-02-01T00:00:00Z"}]}}""")); start() }
        val list = api(s, MemoryTokenStore(Tokens("A1", "R1", 0))).projects(); assertEquals(listOf("p2"), list.map { it.id })
        assertEquals("/api/sync/changes?entity=projects", s.takeRequest().path); assertTrue(s.takeRequest().path!!.contains("afterId=01a22833-6b80-78b2-a4b2-6c2032fd2fd0")); s.shutdown()
    }

    @Test fun `finance, receivables, quotes and the permission probe parse the server shapes`() = runBlocking {
        val s = MockWebServer().apply {
            enqueue(MockResponse().setBody("""{"user":{"id":"u","fullName":"A","email":"a@b.co","isOwner":false},"permissions":{"finance":["view"],"projects":["view"]}}"""))
            enqueue(MockResponse().setBody("""{"user":{"id":"u","fullName":"A","email":"a@b.co","isOwner":false},"permissions":{"projects":["view"]}}"""))
            enqueue(MockResponse().setBody("""{"currencies":{"EGP":{"totals":{"revenue":500000,"otherIncome":10000,"expenses":200000,"profit":310000},"previous":{"profit":100000},"months":[]}}}"""))
            enqueue(MockResponse().setBody("""{"currencies":{"EGP":{"totalMinor":110000,"buckets":{}}}}"""))
            enqueue(MockResponse().setBody("""{"quotes":[{"id":"q1","number":"Q-2026-0001","clientName":"Nile","status":"SENT","currency":"EGP","totalMinor":228000}]}""")); start() }
        val a = api(s, MemoryTokenStore(Tokens("A1", "R1", 0)))
        assertTrue(a.canSeeFinance()); assertFalse(a.canSeeFinance())
        assertEquals(FinanceKpis("EGP", 500000, 10000, 200000, 310000, 100000), a.financeSummary("2026-11-01", "2026-11-30").single())
        assertEquals(mapOf("EGP" to 110000L), a.receivables()); assertEquals("Q-2026-0001", a.quotes().single().number)
        s.takeRequest(); s.takeRequest(); assertEquals("/api/finance/summary?from=2026-11-01&to=2026-11-30", s.takeRequest().path); s.shutdown()
    }

    @Test fun `push token registration and removal hit the right endpoints`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody("""{"ok":true}""")); enqueue(MockResponse().setBody("""{"ok":true}""")); start() }
        val a = api(s, MemoryTokenStore(Tokens("A1", "R1", 0))); a.registerPushToken("tok-" + "x".repeat(30)); a.unregisterPushToken("tok-" + "x".repeat(30))
        val r1 = s.takeRequest(); val r2 = s.takeRequest(); assertEquals("POST /api/me/push-token", "${r1.method} ${r1.path}"); assertEquals("DELETE /api/me/push-token", "${r2.method} ${r2.path}"); assertTrue("tok-" in r2.body.readUtf8()); s.shutdown()
    }

    @Test fun `workspace reads plan, seats, announcement and maintenance from auth me`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody("""{"user":{"id":"u","fullName":"A","email":"a@b.co","isOwner":true},"license":{"state":"EXPIRING","planName":"Studio","maxUsers":25,"daysLeft":12},"usage":{"seats":7},"system":{"announcement":{"text":"Upgrade tonight","level":"warn"},"maintenance":{"on":true,"message":"x"},"flags":{}}}""")); start() }
        assertEquals(Workspace("Studio", "EXPIRING", 7, 25, 12, "Upgrade tonight", true), api(s, MemoryTokenStore(Tokens("A1", "R1", 0))).workspace()); s.shutdown()
    }

    @Test fun `company list and switching replace the stored tokens`() = runBlocking {
        val s = MockWebServer().apply {
            enqueue(MockResponse().setBody("""{"companies":[{"tenantId":"t1","slug":"acme","name":"Acme","role":"OWNER","current":true},{"tenantId":"t2","slug":"beta","name":"Beta","role":"Employee","current":false}]}"""))
            enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"code":"TOTP_REQUIRED"}}"""))
            enqueue(MockResponse().setBody("""{"company":"beta","scope":"full","accessToken":"A9","refreshToken":"R9","expiresIn":900}""")); start() }
        val store = MemoryTokenStore(Tokens("A1", "R1", 0)); val a = api(s, store)
        assertEquals(listOf("acme", "beta"), a.companies().map { it.slug })
        assertEquals("TOTP_REQUIRED", assertFailsWith<ApiException> { a.switchCompany("t2") }.code); assertEquals("R1", store.load()!!.refresh)
        a.switchCompany("t2", "123456"); assertEquals("R9", store.load()!!.refresh); s.takeRequest(); s.takeRequest(); assertTrue("\"totp\":\"123456\"" in s.takeRequest().body.readUtf8()); s.shutdown()
    }

    @Test fun `announcements to acknowledge, and device sessions, use the right endpoints`() = runBlocking {
        val s = MockWebServer().apply {
            enqueue(MockResponse().setBody("""{"announcements":[{"id":"a1","title":"Planned maintenance","body":"Tonight 02:00","status":"SENT"}]}""")); enqueue(MockResponse().setBody("""{"id":"a1","status":"ACKNOWLEDGED"}"""))
            enqueue(MockResponse().setBody("""{"sessions":[{"id":"s1","device":"Pixel 8","ip":"10.0.0.2","lastUsedAt":"2026-12-01T10:00:00Z","current":true},{"id":"s2","device":"Browser","ip":null,"lastUsedAt":null,"current":false}]}""")); enqueue(MockResponse().setBody("{}")); enqueue(MockResponse().setBody("{}")); start() }
        val a = api(s, MemoryTokenStore(Tokens("A1", "R1", 0)))
        assertEquals(listOf(Announcement("a1", "Planned maintenance", "Tonight 02:00")), a.pendingAnnouncements()); a.ackAnnouncement("a1")
        assertEquals(listOf(true, false), a.sessions().map { it.current }); a.revokeSession("s2"); a.revokeOtherSessions()
        assertEquals(listOf("GET /api/announcements/pending", "POST /api/announcements/a1/ack", "GET /api/me/sessions", "DELETE /api/me/sessions/s2", "POST /api/me/sessions/revoke-others"), (1..5).map { s.takeRequest().let { r -> "${r.method} ${r.path}" } }); s.shutdown()
    }

    @Test fun `a server error keeps only a well-formed reference id for support`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setResponseCode(500).setBody("""{"error":{"code":"INTERNAL","errorId":"err_6a8c60dbe383"}}""")); enqueue(MockResponse().setResponseCode(500).setBody("""{"error":{"code":"INTERNAL","errorId":"<script>alert(1)</script>"}}""")); start() }
        val a = api(s, MemoryTokenStore(Tokens("A1", "R1", 0)))
        assertEquals("err_6a8c60dbe383", assertFailsWith<ApiException> { a.dashboard() }.errorId); assertNull(assertFailsWith<ApiException> { a.dashboard() }.errorId); s.shutdown()
    }

    @Test fun `a person without the licence permission gets no plan details and the app still reads them as empty`() = runBlocking {
        val s = MockWebServer().apply { enqueue(MockResponse().setBody("""{"user":{"id":"u","fullName":"A","email":"a@b.co","isOwner":false},"usage":null,"license":{"state":"ACTIVE","planName":null,"maxUsers":0,"daysLeft":null,"expiresAt":null,"readOnlyUntil":null,"features":{}},"system":{"announcement":null,"maintenance":{"on":false}}}""")); start() }
        val w = api(s, MemoryTokenStore(Tokens("A1", "R1", 0))).workspace(); assertNull(w.planName); assertEquals(0, w.seatsUsed); assertEquals("ACTIVE", w.state); s.shutdown()
    }
}
