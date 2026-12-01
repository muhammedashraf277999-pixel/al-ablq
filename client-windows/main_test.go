package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"testing/fstest"
)

func newApp(t *testing.T, server string) (*app, *httptest.Server) {
	t.Helper()
	t.Setenv("MUHANDES_ALLOW_HTTP", "1")
	a := &app{dir: t.TempDir(), port: 47831, log: &log{}, ui: fstest.MapFS{"index.html": {Data: []byte("EMBEDDED-INDEX")}, "assets/app.js": {Data: []byte("EMBEDDED-JS")}}}
	a.cfg = config{ServerURL: server}
	a.hc = a.client()
	ts := httptest.NewUnstartedServer(a.routes())
	ts.Config.Addr = "127.0.0.1:0"
	ts.Start()
	return a, ts
}

// every request must look like it comes from the app's own window: Host localhost:47831
func get(t *testing.T, base, p string, hdr map[string]string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", base+p, nil)
	req.Host = "localhost:47831"
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err.Error()
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp, string(b)
}

func TestPagesComeFromTheServerWhenItAnswersAndFromTheExeWhenItDoesNot(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, "SERVER-PAGE "+r.URL.Path)
	}))
	a, ts := newApp(t, up.URL)
	defer ts.Close()
	if _, b := get(t, ts.URL, "/projects", nil); b != "SERVER-PAGE /projects" {
		t.Fatalf("server up: got %q", b)
	}
	up.Close() // the server goes away
	if _, b := get(t, ts.URL, "/projects", nil); b != "EMBEDDED-INDEX" {
		t.Fatalf("server down, route: got %q", b)
	}
	if _, b := get(t, ts.URL, "/assets/app.js", nil); b != "EMBEDDED-JS" {
		t.Fatalf("server down, asset: got %q", b)
	}
	_ = a
}

func TestApiIsForwardedWithTheServersOwnOriginAndDropsWhenTheServerIsGone(t *testing.T) {
	var seen struct{ origin, host, path, method string }
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen.origin, seen.host, seen.path, seen.method = r.Header.Get("Origin"), r.Host, r.URL.Path, r.Method
		http.SetCookie(w, &http.Cookie{Name: "__Host-at", Value: "x", Path: "/", Secure: true, HttpOnly: true})
		w.Header().Add("Set-Cookie", "other=1; Domain=server.example; Path=/")
		io.WriteString(w, `{"ok":true}`)
	}))
	a, ts := newApp(t, up.URL)
	defer ts.Close()
	req, _ := http.NewRequest("POST", ts.URL+"/api/auth/login", strings.NewReader("{}"))
	req.Host = "localhost:47831"
	req.Header.Set("Origin", "http://localhost:47831")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	su, _ := url.Parse(up.URL)
	if string(b) != `{"ok":true}` || seen.path != "/api/auth/login" || seen.method != "POST" || seen.origin != "http://"+su.Host || seen.host != su.Host {
		t.Fatalf("forwarding wrong: body=%q seen=%+v", b, seen)
	}
	for _, c := range resp.Header.Values("Set-Cookie") {
		if strings.Contains(strings.ToLower(c), "domain=") {
			t.Fatalf("cookie keeps a Domain: %s", c)
		}
	}
	up.Close()
	req2, _ := http.NewRequest("GET", ts.URL+"/api/auth/me", nil)
	req2.Host = "localhost:47831"
	if resp, err := http.DefaultClient.Do(req2); err == nil {
		resp.Body.Close()
		t.Fatalf("a dead server must look like a lost network (dropped connection), got HTTP %d", resp.StatusCode)
	}
	_ = a
}

func TestOnlyTheAppsOwnWindowMayTalkToIt(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "x") }))
	defer up.Close()
	_, ts := newApp(t, up.URL)
	defer ts.Close()
	if r, _ := get(t, ts.URL, "/", map[string]string{"Origin": "https://evil.example"}); r == nil || r.StatusCode != 403 {
		t.Fatal("foreign Origin must be refused")
	}
	req, _ := http.NewRequest("GET", ts.URL+"/", nil)
	req.Host = "evil.example:47831" // DNS rebinding
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 403 {
		t.Fatal("foreign Host must be refused")
	}
	resp.Body.Close()
}

func TestSetupAcceptsOnlyARealServerAndRemembersIt(t *testing.T) {
	real := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/public/app-config" {
			io.WriteString(w, `{"apiVersion":1}`)
			return
		}
		http.NotFound(w, r)
	}))
	defer real.Close()
	other := httptest.NewServer(http.NotFoundHandler())
	defer other.Close()
	a, ts := newApp(t, "")
	defer ts.Close()
	if r, _ := get(t, ts.URL, "/", nil); r == nil || r.Request.URL.Path != "/__setup" {
		t.Fatal("no server configured: the first screen must be the setup page")
	}
	post := func(server string) (int, string) {
		req, _ := http.NewRequest("POST", ts.URL+"/__setup", strings.NewReader(url.Values{"server": {server}}.Encode()))
		req.Host = "localhost:47831"
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		c := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, string(b)
	}
	if code, body := post(other.URL); code != 200 || !strings.Contains(body, "does not look like") {
		t.Fatalf("a non-Muhandes address must be refused: %d %s", code, body)
	}
	t.Setenv("MUHANDES_ALLOW_HTTP", "")
	if code, body := post(real.URL); code != 200 || !strings.Contains(body, "https://") {
		t.Fatalf("plain http must be refused in real use: %d", code)
	}
	t.Setenv("MUHANDES_ALLOW_HTTP", "1")
	if code, _ := post(real.URL); code != 303 {
		t.Fatalf("a real server must be accepted, got %d", code)
	}
	if su, ok := a.server(); !ok || su.String() != real.URL {
		t.Fatal("the address was not remembered")
	}
	b := New(t, a.dir)
	if !strings.Contains(b, real.URL) {
		t.Fatalf("not saved to disk: %s", b)
	}
}

func New(t *testing.T, dir string) string {
	b, err := readFile(dir + "/config.json")
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func readFile(p string) (string, error) { b, err := os.ReadFile(p); return string(b), err }
