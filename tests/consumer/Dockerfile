FROM node:24-bookworm-slim
WORKDIR /consumer
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json sdk.tgz runtime.tgz ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY prisma ./prisma
RUN ./node_modules/.bin/prisma generate
COPY fixture ./fixture
RUN ./node_modules/.bin/tsc -p fixture
CMD ["node", "--test", "--test-timeout=90000", "dist/contract.test.js"]
