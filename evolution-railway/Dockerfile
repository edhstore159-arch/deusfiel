# Use official public Evolution API image from EvolutionAPI org
FROM ghcr.io/evolutionapi/evolution-api:v2.3.8

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1

EXPOSE 8080

CMD ["evolution-api"]