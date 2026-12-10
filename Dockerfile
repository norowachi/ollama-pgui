# Build stage
# Node runs the toolchain (vue-tsc needs it); bun installs from bun.lock
FROM node:26-alpine AS build
RUN npm install -g bun
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
# "/" = talk to Ollama through this container's /api proxy (same origin, no CORS setup needed)
ARG VITE_OLLAMA_URL=/
ENV VITE_OLLAMA_URL=$VITE_OLLAMA_URL
RUN bun run build

# API server: stores chats in PostgreSQL. Node runs the TypeScript directly (no build step).
FROM node:26-alpine AS server
ENV NODE_ENV=production
WORKDIR /app
# The API needs three packages. The app's package.json also lists the whole frontend toolchain,
# so install only those three (same version ranges) instead of ~400 packages.
COPY package.json ./root-package.json
RUN node -e "const p=require('./root-package.json');const keep=['hono','@hono/node-server','pg'];require('fs').writeFileSync('package.json',JSON.stringify({name:'ollama-gui-server',private:true,type:'module',dependencies:Object.fromEntries(keep.map(k=>[k,p.dependencies[k]]))}))" \
 && rm root-package.json \
 && npm install --omit=dev --no-audit --no-fund
COPY server ./server
USER node
EXPOSE 3001
CMD ["node", "server/index.ts"]

# Web stage (default target)
FROM nginx:stable-alpine AS web
# Where nginx forwards /api. Override with -e OLLAMA_URL=http://my-gpu-box:11434
ENV OLLAMA_URL=http://host.docker.internal:11434
# Where nginx forwards /_api (the chat history server)
ENV API_URL=http://server:3001
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
