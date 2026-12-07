FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY process.mjs server.mjs ./
ENV PORT=8080 PROCESSOR_HOST=0.0.0.0 PROCESSOR_WORK=/work
RUN mkdir /work && chown node:node /work
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
