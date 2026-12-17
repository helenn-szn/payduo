# PayDuo on Fly.io: the app, the hub node, Tolu's demo wallet node, and a Fiber node for
# every person who signs up, all on one small server. Data lives on the /data volume.
FROM node:22-bookworm-slim

ARG FNN_VERSION=0.10.1
ARG CKB_CLI_VERSION=1.12.0

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tar \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app/bin
RUN curl -sSfL -o fnn.tgz https://github.com/nervosnetwork/fiber/releases/download/v${FNN_VERSION}/fnn_v${FNN_VERSION}-x86_64-linux-portable.tar.gz \
  && tar xzf fnn.tgz && rm fnn.tgz \
  && curl -sSfL -o cli.tgz https://github.com/nervosnetwork/ckb-cli/releases/download/v${CKB_CLI_VERSION}/ckb-cli_v${CKB_CLI_VERSION}_x86_64-unknown-linux-gnu.tar.gz \
  && tar xzf cli.tgz && mv ckb-cli_*/ckb-cli ./ckb-cli && rm -rf cli.tgz ckb-cli_* \
  && ./fnn --version && ./ckb-cli --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
RUN chmod +x deploy/start.sh

ENV FNN_VERSION=${FNN_VERSION} \
    NODE_ENV=production \
    PAYDUO_CONFIG=deploy/config.fly.json \
    PAYDUO_DATA_DIR=/data/payduo \
    HOME=/data/home

EXPOSE 3000
CMD ["deploy/start.sh"]
