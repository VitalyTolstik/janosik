# Runtime consumer test

Run `npm run test:consumer` from the repository root after `npm ci` and `npm run prisma:generate -w backend`. The test needs Node.js 24 and Docker Compose. It builds the packages locally and publishes nothing.

The runner prepares a temporary directory outside the checkout. npm derives a consumer lock from the product lock and its overrides. Only the two local archives may add new package contents. The image installs that lock with `npm ci` and compiles the fixture against the installed declarations.

At runtime the consumer and disposable PostgreSQL share a loopback-only network namespace. The fixture applies the matching migrations, creates test accounts and logs in through HTTP. Only the test container can reach the API. No host ports, source mount, SMTP or external service is required.

The extended host writes a synthetic counter in the current transaction. A second command can reject the entire batch. An intentional database constraint failure tests rollback after a policy allowed the operation. The resulting HTTP 500 is expected once per mode. A final committed column creation delimits the event stream so the test can check exactly which card additions reached subscribers.

The standalone run uses a separate board in the same disposable database. Both competing writes must succeed and the counter must remain untouched. Compose removes the test containers, volumes and local image on exit.

The fixture pulls the official Node.js and PostgreSQL images from Amazon ECR Public so a Docker Hub login failure on a shared runner cannot block this test. When updating a tag, compare its manifest digest in both registries with `docker buildx imagetools inspect` and pin the matching digest.
