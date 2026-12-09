FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
WORKDIR /app
COPY . .
RUN chmod 755 /app/hugo && mkdir /render-work && chown node:node /render-work
ENV HUGO_BINARY=/app/hugo RENDER_WORK=/render-work RENDER_HOST=0.0.0.0 PORT=8080 HUGO_SOCIAL_SNAPSHOTS=/app/social.json
USER node
EXPOSE 8080
CMD ["node", "emdash-spike/renderer/server.mjs"]
