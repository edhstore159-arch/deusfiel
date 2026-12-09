# Use official public Evolution API image from EvolutionAPI org (Docker Hub)
FROM evoapicloud/evolution-api:v2.3.8

# Health check using curl (more commonly available)
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD curl -f http://localhost:8080/health || exit 1

EXPOSE 8080

CMD ["evolution-api"]