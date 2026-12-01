package app.folio.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ConnectTest {
    @Test fun normalizesWhatPeopleType() {
        assertEquals("https://erp.example.com", normalizeServerUrl("erp.example.com/", false))
        assertEquals("https://erp.example.com:8443", normalizeServerUrl("https://erp.example.com:8443/app?x=1", false))
        assertEquals("http://192.168.1.18:3000", normalizeServerUrl("192.168.1.18:3000", true))
        assertEquals("https://a.trycloudflare.com", normalizeServerUrl("a.trycloudflare.com", true))
        assertNull(normalizeServerUrl("", true)); assertNull(normalizeServerUrl("   ", false))
    }
    @Test fun releaseRefusesPlainHttp() {
        assertNull(normalizeServerUrl("http://192.168.1.18:3000", false)); assertEquals("https://192.168.1.18:3000", normalizeServerUrl("192.168.1.18:3000", false))
        assertNull(normalizeServerUrl("ftp://x.com", true))
    }
    @Test fun connectCodeFillsServerAndCompany() {
        assertEquals("https://a.example.com" to "acme-co", parseConnectCode("muhandes://connect?server=https%3A%2F%2Fa.example.com&company=Acme-Co", false))
        assertEquals("https://a.example.com" to null, parseConnectCode("https://a.example.com", false))
    }
    @Test fun connectCodeRejectsBadInput() {
        assertNull(parseConnectCode("muhandes://connect?company=acme", false))
        assertNull(parseConnectCode("muhandes://connect?server=http%3A%2F%2Fevil.test", false))
        assertNull(parseConnectCode("x".repeat(700), true))
        assertEquals("https://a.example.com" to null, parseConnectCode("muhandes://connect?server=https%3A%2F%2Fa.example.com&company=a%20b%3Bdrop", false)) // junk company is ignored, not trusted
    }
}
