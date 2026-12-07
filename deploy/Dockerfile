FROM oven/bun:1

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build:client

ENV PORT=8787 \
    DATA_DIR=/data

VOLUME /data
EXPOSE 8787

CMD ["bun", "run", "server/src/index.node.ts"]
