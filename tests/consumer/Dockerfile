FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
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
