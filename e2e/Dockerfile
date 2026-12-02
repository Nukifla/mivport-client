FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
WORKDIR /e2e
RUN npm init -y >/dev/null && npm install --silent playwright-core@1.50.1
