# DeusFiel: um servico so na Railway, com o painel (Vite, src/) e o backend (backend/).
FROM node:22-slim AS painel
WORKDIR /painel
COPY package.json package-lock.json ./
RUN npm install --legacy-peer-deps --no-audit --no-fund
COPY index.html vite.config.ts tsconfig*.json tailwind.config.ts postcss.config.js components.json ./
COPY public ./public
COPY src ./src
COPY supabase/functions ./supabase/functions
# Valores publicos, embutidos no JavaScript do painel (a chave anon do Supabase e publica).
ARG VITE_BACKEND_URL=https://deusfiel-production.up.railway.app
ARG VITE_SUPABASE_URL=https://uzzbgjwpfxokagrvmdoa.supabase.co
ARG VITE_SUPABASE_PROJECT_ID=uzzbgjwpfxokagrvmdoa
ARG VITE_SUPABASE_PUBLISHABLE_KEY=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InV6emJnandwZnhva2FncnZtZG9hIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQyNDk2NzgsImV4cCI6MjA5OTgyNTY3OH0.4lX8OydcmKTx_U2A0MvMCs1-ZBKpQUcKFjSFsNfBttc
RUN npm run build

FROM node:22-slim
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm install --omit=dev --legacy-peer-deps --no-audit --no-fund
COPY backend/ ./
COPY --from=painel /painel/dist ./painel
ENV NODE_ENV=production
ENV EXTRA_PORT=8001
EXPOSE 8080 8001
CMD ["node", "server.js"]
