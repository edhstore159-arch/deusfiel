# Backend Node (Express) do DeusFiel. O WhatsApp (Baileys) roda na Railway (repo baileys-whatsapp).
FROM node:22-slim
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm install --omit=dev --legacy-peer-deps --no-audit --no-fund
COPY backend/ ./
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.js"]
