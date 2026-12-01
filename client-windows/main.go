// Muhandes Manager desktop client: ONE .exe for Windows. It opens the company app in its own window, connected to your server, and keeps working on this computer when the server cannot be reached.
//
// How: the exe runs a tiny web server that listens ONLY on this computer (127.0.0.1) and shows the app in an app-style Edge/Chrome window pointed at it.
//   - page files (the app itself): fetched from your server when it answers (so the app is always the current version); the copy built into this exe is used when it does not
//   - /api/...: forwarded to your server. When the server cannot be reached the connection is dropped exactly like a lost network, so the app's own offline mode takes over:
//     entries are stored encrypted on this computer and sent once, in order, when the server is back (that is what the web app already does offline; this exe makes sure the app can START offline too)
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

//go:embed all:web
var embedded embed.FS

var defaultServer = "" // set at build time: -ldflags "-X main.defaultServer=https://app.example.com"

const defaultPort = 47831 // fixed: the browser keeps the offline data per address, so the address must never change

type config struct {
	ServerURL string `json:"serverUrl"`
	CAFile    string `json:"caFile,omitempty"` // an extra certificate authority to trust (an office server's own CA)
}

type app struct {
	mu   sync.RWMutex
	cfg  config
	dir  string
	port int
	ui   fs.FS
	hc   *http.Client
	log  *log
}

type log struct{ f *os.File }

func (l *log) printf(format string, a ...any) {
	if l.f != nil {
		fmt.Fprintf(l.f, time.Now().Format("15:04:05 ")+format+"\n", a...)
	}
}

func configDir() string {
	if d := os.Getenv("MUHANDES_HOME"); d != "" {
		return d
	}
	base, err := os.UserConfigDir()
	if err != nil {
		base = "."
	}
	return filepath.Join(base, "MuhandesManager")
}

func (a *app) load() {
	a.cfg = config{ServerURL: defaultServer}
	if b, err := os.ReadFile(filepath.Join(a.dir, "config.json")); err == nil {
		_ = json.Unmarshal(b, &a.cfg)
	} else if exe, err := os.Executable(); err == nil { // a server.txt next to the exe sets the server without any typing (handy to hand out)
		if b, err := os.ReadFile(filepath.Join(filepath.Dir(exe), "server.txt")); err == nil {
			a.cfg.ServerURL = strings.TrimSpace(string(b))
		}
	}
	a.hc = a.client()
}

// client builds the HTTPS client for the server. TLS verification is never switched off; an office CA file can be added to the trusted ones.
func (a *app) client() *http.Client {
	pool, _ := x509.SystemCertPool()
	if pool == nil {
		pool = x509.NewCertPool()
	}
	if a.cfg.CAFile != "" {
		if pem, err := os.ReadFile(a.cfg.CAFile); err == nil {
			pool.AppendCertsFromPEM(pem)
		}
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}, DialContext: (&net.Dialer{Timeout: 4 * time.Second}).DialContext, ResponseHeaderTimeout: 30 * time.Second, MaxIdleConnsPerHost: 8}
	return &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (a *app) server() (*url.URL, bool) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	u, err := url.Parse(a.cfg.ServerURL)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return nil, false
	}
	return u, true
}

func validServerURL(raw string, allowHTTP bool) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return "", errors.New("not a web address")
	}
	if u.Scheme != "https" && !(allowHTTP && u.Scheme == "http") {
		return "", errors.New("the server address must start with https://")
	}
	return strings.TrimRight(u.Scheme+"://"+u.Host, "/"), nil
}

func (a *app) origins() map[string]bool {
	p := fmt.Sprint(a.port)
	return map[string]bool{"http://localhost:" + p: true, "http://127.0.0.1:" + p: true}
}

// guard: only this computer's own window may talk to the local server (blocks other web pages and DNS-rebinding tricks).
func (a *app) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if !a.origins()["http://"+host] {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if o := r.Header.Get("Origin"); o != "" && !a.origins()[o] {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(w, r)
	})
}

func (a *app) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/__ping", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "muhandes") })
	mux.HandleFunc("/__status", a.status)
	mux.HandleFunc("/__setup", a.setup)
	mux.HandleFunc("/api/", a.api)
	mux.HandleFunc("/", a.page)
	return a.guard(mux)
}

func (a *app) status(w http.ResponseWriter, _ *http.Request) {
	su, ok := a.server()
	online := false
	if ok {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, su.String()+"/health/live", nil)
		if resp, err := a.hc.Do(req); err == nil {
			online = resp.StatusCode == 200
			resp.Body.Close()
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"configured": ok, "online": online, "server": a.cfg.ServerURL})
}

const setupPage = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Muhandes Manager</title>
<style>*{box-sizing:border-box}body{font:16px "Segoe UI",system-ui,sans-serif;color:#f4f7fb;display:grid;place-items:center;min-height:100vh;margin:0;background:radial-gradient(900px 500px at 15%% 0%%,#1d4f8f55,transparent),radial-gradient(700px 500px at 100%% 100%%,#e7ae2e22,transparent),#071a30}
main{background:linear-gradient(160deg,#ffffff18,#ffffff08);border:1px solid #ffffff26;backdrop-filter:blur(14px);padding:36px 32px;border-radius:22px;max-width:480px;width:92%%;box-shadow:0 30px 80px #0008;animation:in .5s ease both}
@keyframes in{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
.mark{width:64px;height:64px;border-radius:18px;background:linear-gradient(135deg,#e7ae2e,#f6d77c);display:grid;place-items:center;font-weight:800;font-size:30px;color:#0c2847;margin-bottom:18px;box-shadow:0 10px 30px #e7ae2e55}
h1{font-size:22px;margin:0 0 4px}p{color:#b9c8dc;margin:0 0 18px;line-height:1.6}label{font-size:13px;color:#b9c8dc}
input{width:100%%;font:inherit;padding:13px 14px;border-radius:12px;border:1px solid #ffffff30;background:#0a2240;color:#fff;margin:6px 0 14px;outline:0}input:focus{border-color:#e7ae2e;box-shadow:0 0 0 3px #e7ae2e33}
button{width:100%%;font:inherit;font-weight:700;padding:13px;border-radius:12px;border:0;background:linear-gradient(135deg,#e7ae2e,#f6d77c);color:#0c2847;cursor:pointer;transition:transform .15s,box-shadow .15s}button:hover{transform:translateY(-1px);box-shadow:0 10px 24px #e7ae2e44}
.e{color:#ffb4b4;margin:14px 0 0;min-height:1em}small{display:block;margin-top:18px;color:#7f93ad}</style>
<main><div class="mark">م</div><h1>Muhandes Manager · مهندس مانجر</h1><p>Connect this computer to your company server. / اربط هذا الجهاز بخادم شركتك.</p>
<form method="post"><label>Server address / عنوان الخادم</label><input name="server" placeholder="https://app.your-company.com" value="%s" required dir="ltr" autofocus><button>Connect / اتصال</button></form><p class="e">%s</p>
<small>Works offline once connected; syncs automatically when the server is back. / يعمل بدون اتصال ويزامن تلقائيًا عند عودة الخادم.</small></main>`

func (a *app) setup(w http.ResponseWriter, r *http.Request) {
	msg := ""
	if r.Method == http.MethodPost {
		_ = r.ParseForm()
		u, err := validServerURL(r.PostForm.Get("server"), os.Getenv("MUHANDES_ALLOW_HTTP") == "1")
		if err == nil {
			// the address must really be a Muhandes Manager server: it answers the public app-config
			ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u+"/api/public/app-config", nil)
			resp, e := a.hc.Do(req)
			switch {
			case e != nil:
				err = fmt.Errorf("cannot reach that server (%v)", e)
			case resp.StatusCode != 200:
				err = errors.New("that address does not look like a Muhandes Manager server")
			default:
				var cfg config = a.cfg
				cfg.ServerURL = u
				b, _ := json.Marshal(cfg)
				if e := os.MkdirAll(a.dir, 0o700); e == nil {
					e = os.WriteFile(filepath.Join(a.dir, "config.json"), b, 0o600)
					err = e
				}
				if err == nil {
					a.mu.Lock()
					a.cfg = cfg
					a.mu.Unlock()
					http.Redirect(w, r, "/", http.StatusSeeOther)
					return
				}
			}
			if resp != nil {
				resp.Body.Close()
			}
		}
		msg = err.Error()
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	su, _ := a.server()
	cur := ""
	if su != nil {
		cur = su.String()
	}
	fmt.Fprintf(w, setupPage, htmlEscape(cur), htmlEscape(msg))
}

func htmlEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;").Replace(s)
}

// api forwards to the server. If the server cannot be reached the connection is aborted (like a dropped network), so the app switches to its offline mode.
func (a *app) api(w http.ResponseWriter, r *http.Request) {
	su, ok := a.server()
	if !ok {
		panic(http.ErrAbortHandler)
	}
	rp := &httputil.ReverseProxy{
		Director: func(req *http.Request) {
			req.URL.Scheme, req.URL.Host = su.Scheme, su.Host
			req.Host = su.Host
			origin := su.Scheme + "://" + su.Host
			req.Header.Del("X-Client-Origin") // never trust a value the page set itself
			if o := req.Header.Get("Origin"); o != "" {
				req.Header.Set("X-Client-Origin", o) // passkeys are bound to the address the window really uses; the server checks it against its allowed list
				req.Header.Set("Origin", origin)
			}
			if ref := req.Header.Get("Referer"); ref != "" {
				if ru, err := url.Parse(ref); err == nil {
					ru.Scheme, ru.Host = su.Scheme, su.Host
					req.Header.Set("Referer", ru.String())
				}
			}
			req.Header.Del("X-Forwarded-For")
		},
		Transport: a.hc.Transport,
		ErrorHandler: func(_ http.ResponseWriter, _ *http.Request, err error) {
			a.log.printf("server unreachable: %v", err)
			panic(http.ErrAbortHandler)
		},
		ModifyResponse: func(resp *http.Response) error { // cookies from the server are meant for the server's own address; keep them host-only here
			cs := resp.Header.Values("Set-Cookie")
			if len(cs) == 0 {
				return nil
			}
			resp.Header.Del("Set-Cookie")
			for _, c := range cs {
				parts := strings.Split(c, ";")
				kept := []string{parts[0]}
				for _, p := range parts[1:] {
					l := strings.ToLower(strings.TrimSpace(p))
					if strings.HasPrefix(l, "domain=") {
						continue
					}
					kept = append(kept, p)
				}
				resp.Header.Add("Set-Cookie", strings.Join(kept, ";"))
			}
			return nil
		},
	}
	rp.ServeHTTP(w, r)
}

// page serves the app's files: the server's current ones when it answers, otherwise the copy built into this exe.
func (a *app) page(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.server(); !ok && r.URL.Path == "/" {
		http.Redirect(w, r, "/__setup", http.StatusFound)
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	if su, ok := a.server(); ok && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, su.String()+clean, nil)
		req.Header.Set("Accept", r.Header.Get("Accept"))
		if resp, err := a.hc.Do(req); err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == 200 {
				for _, h := range []string{"Content-Type", "Cache-Control", "Etag"} {
					if v := resp.Header.Get(h); v != "" {
						w.Header().Set(h, v)
					}
				}
				w.WriteHeader(200)
				io.Copy(w, resp.Body)
				return
			}
		}
	}
	a.embeddedPage(w, r, clean)
}

func (a *app) embeddedPage(w http.ResponseWriter, r *http.Request, clean string) {
	name := strings.TrimPrefix(clean, "/")
	if name == "" || !strings.Contains(path.Base(name), ".") { // an app route such as /projects: every route is the same index.html
		name = "index.html"
	}
	f, err := a.ui.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	st, _ := f.Stat()
	if st.IsDir() {
		http.NotFound(w, r)
		return
	}
	if rs, ok := f.(io.ReadSeeker); ok {
		http.ServeContent(w, r, name, st.ModTime(), rs)
		return
	}
	io.Copy(w, f)
}

func (a *app) running() bool {
	c := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d/__ping", a.port))
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 20))
	return string(b) == "muhandes"
}

func browserPath() string {
	if runtime.GOOS != "windows" {
		for _, n := range []string{"microsoft-edge", "google-chrome", "chromium"} {
			if p, err := exec.LookPath(n); err == nil {
				return p
			}
		}
		return ""
	}
	var c []string
	for _, env := range []string{"ProgramFiles(x86)", "ProgramFiles", "LocalAppData"} {
		if b := os.Getenv(env); b != "" {
			c = append(c, filepath.Join(b, `Microsoft\Edge\Application\msedge.exe`), filepath.Join(b, `Google\Chrome\Application\chrome.exe`))
		}
	}
	for _, p := range c {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

func main() {
	port := flag.Int("port", defaultPort, "local port (keep the default: the offline data is stored per address)")
	noWindow := flag.Bool("no-window", false, "run only the local server (for testing)")
	shortcut := flag.Bool("shortcut", false, "create a desktop shortcut and exit")
	flag.Parse()
	a := &app{dir: configDir(), port: *port, log: &log{}}
	_ = os.MkdirAll(a.dir, 0o700)
	if f, err := os.OpenFile(filepath.Join(a.dir, "client.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		a.log.f = f
		defer f.Close()
	}
	sub, err := fs.Sub(embedded, "web")
	if err != nil {
		panic(err)
	}
	a.ui = sub
	a.load()
	if *shortcut {
		makeShortcut()
		return
	}
	start := fmt.Sprintf("http://localhost:%d/", a.port)
	if a.running() { // a second launch just opens another window on the running one
		openWindow(start, a.dir, *noWindow)
		return
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", a.port))
	if err != nil {
		a.log.printf("cannot listen on %d: %v", a.port, err)
		fmt.Fprintln(os.Stderr, "port busy:", err)
		os.Exit(1)
	}
	srv := &http.Server{Handler: a.routes(), ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	a.log.printf("listening on %s", ln.Addr())
	if *noWindow {
		select {}
	}
	openWindow(start, a.dir, false) // returns when the window is closed
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}

func openWindow(startURL, dir string, skip bool) {
	if skip {
		return
	}
	b := browserPath()
	if b == "" {
		fmt.Fprintln(os.Stderr, "Microsoft Edge or Google Chrome is required")
		os.Exit(2)
	}
	cmd := exec.Command(b, "--app="+startURL, "--user-data-dir="+filepath.Join(dir, "profile"), "--no-first-run", "--no-default-browser-check", "--window-size=1360,860")
	_ = cmd.Run() // waits until the window is closed
}

func makeShortcut() {
	if runtime.GOOS != "windows" {
		return
	}
	exe, _ := os.Executable()
	ps := fmt.Sprintf(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop')+'\Muhandes Manager.lnk');$s.TargetPath='%s';$s.Save()`, strings.ReplaceAll(exe, "'", "''"))
	_ = exec.Command("powershell", "-NoProfile", "-Command", ps).Run()
}
