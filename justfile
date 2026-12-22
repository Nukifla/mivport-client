# Serve the client on http://localhost:8090 (the API must run on :8080,
# see ../mivport: `just up`).
serve:
    python3 -m http.server 8090 --bind 127.0.0.1

# Browser test (needs the API and `just serve` running). Leaves test data behind.
e2e:
    docker build -q -t mivport-client-e2e e2e >/dev/null
    mkdir -p e2e/out
    # The API's log has the mails (sign-up links)
    timeout 600 docker logs -f --since 1s mivport-api-1 > e2e/out/api.log 2>&1 &
    docker run --rm --network host -v {{justfile_directory()}}/e2e/test.mjs:/e2e/test.mjs:ro -v {{justfile_directory()}}/e2e/out:/out mivport-client-e2e node test.mjs

# Production recipes (deploy) live in prod.just, kept out of git
import? 'prod.just'
