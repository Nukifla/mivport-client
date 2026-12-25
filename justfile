# Serve the client on http://localhost:8090 (the API must run on :8080,
# see ../mivport: `just up`).
serve:
    #!/usr/bin/env python3
    # As Caddy does in production: /terms serves terms.html.
    import http.server, os
    class Handler(http.server.SimpleHTTPRequestHandler):
        def translate_path(self, path):
            f = super().translate_path(path)
            return f + '.html' if not os.path.exists(f) and os.path.exists(f + '.html') else f
    http.server.ThreadingHTTPServer(('127.0.0.1', 8090), Handler).serve_forever()

# Browser test (needs the API and `just serve` running). Leaves test data behind.
e2e:
    docker build -q -t mivport-client-e2e e2e >/dev/null
    mkdir -p e2e/out
    # The API's log has the mails (sign-up links)
    timeout 600 docker logs -f --since 1s mivport-api-1 > e2e/out/api.log 2>&1 &
    docker run --rm --network host -v {{justfile_directory()}}/e2e/test.mjs:/e2e/test.mjs:ro -v {{justfile_directory()}}/e2e/out:/out mivport-client-e2e node test.mjs

# Production recipes (deploy) live in prod.just, kept out of git
import? 'prod.just'
