# Agent workloads on a self-hosted instance

**Local measurements, 14 December 2026.** See the [Russian summary](#результаты-нагрузочного-теста),
[run data](agent-capacity-results.json), [reproduction steps](../scripts/perf/README.md)
and [local references and nightly revision](../scripts/perf/baselines.json).

The API on commit `47e6aa9b` ran on Ubuntu 24.04 in WSL, linux/amd64, with
16 logical CPUs and 11.68 GiB available to Docker. The generator, one API
process, PostgreSQL, Redis and the journal shared this machine. Each profile
used a clean Compose project. The PR, C and A workloads ran in sequence.
The B and D repeats overlapped the SSE test in separate projects. A second
SSE instance was also running during F. Treat comparisons as provisional.

## Results

All times are milliseconds. p95 is over HTTP attempts with recorded timing.
Claim and move are separate operations. RSS is the largest sample for the
API process in MiB. A cycle includes picking a card, claiming it, commenting
and moving it. Each agent used its own Reviewer key for one shared owner.

| Profile | Load | Cycles | HTTP p95 | Claim p95 | Move p95 | API RSS |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| PR | 50 agents, 1 board | 602 | 97.6 | 99.7 | 136.7 | 449 |
| C | 100 agents, 1 board | 601 | 96.9 | 105.0 | 142.0 | 457 |
| A | 500 agents, 20 boards | 3,428 | 4,853.8 | 4,724.0 | 5,087.7 | 542 |
| B | 1,000 agents, 50 boards | 3,356 | 9,004.8 | 8,531.2 | 9,704.2 | 598 |
| D | 500 agents, 1 board | 999 | 95.9 | 76.4 | 109.3 | 472 |
| E | 3,000 SSE streams | — | 9.2 open | — | — | 382 |
| F | 500 concurrent reads of a 1,000-card board | — | 2,708.5 | — | — | 544 |

- **Light and infrequent writes.** C stayed below the 1 s command target.
  D ran once per minute per agent. It met the 2 s command target. Queue wait
  was not instrumented separately. These profiles have different cadences.
- **Sustained writes.** A missed 500 ms and B missed 1 s. The closed-loop
  workers slowed under load. A and B finished about 29 cycles per second
  each despite doubling the number of agents. There were 34 and 42 claim
  conflicts respectively. At the two-minute stop, the driver cancelled 500
  requests in A, 1,000 in B and one in D. These appear as `-1` in the raw
  counters. No claim cleanup remained unresolved on the reported runs.
- **Subscriptions and reads.** All 3,000 streams remained connected for
  600,000 ms after ramp-up. RSS was below 800 MiB. Open latency says nothing
  about event delivery latency. Heartbeat QPS and fan-out remain unmeasured.
  F returned 500 successful responses and missed the 500 ms target.
- **Limits.** No profile returned 429 or 5xx. To isolate one shared test
  account, the fixture set rate budgets to 120,000 per minute and allowed
  3,100 streams per user for E. These figures cannot establish default
  quota behavior, end-to-end MCP latency or multi-tenant capacity.

## Sizing and release checks

Start with the [self-host prerequisites](SELF-HOSTING.md#prerequisites).
For a small deployment, replay the PR and C workloads on representative
boards and check latency and error rates before increasing concurrency.
For busy boards, spread work over time, limit active writers and measure
again. Include the memory used by PostgreSQL, Redis, the journal, MCP and
the operating system in addition to the API. Reserve separate space for
uploads and verified backups. The [local journal](local-log-journal.md)
defaults to ten files of 100 MiB. Its rotation does not bound PostgreSQL
history. Monitor those volumes separately.

The [capacity checks](../scripts/perf/README.md#nightly-and-release-checks)
run nightly, on demand and before publication. CI measures both images
sequentially on the same runner. The 50-agent profile (`pr`) permits up to
2× the all-request p95 of the latest successful nightly on a different commit.
A manual run can select the exact PR base instead. Profiles C and A permit
1.2× the p95 of the fixed reference. Regression limits and target latency
answer different questions. A passing comparison can still miss a product target. Repeat
measurements on the relevant GitHub runners before treating them as stable.
For a release decision use a separate generator host, fixed resources, real
quota settings, an MCP workload, database metrics and timed SSE delivery.

## Результаты нагрузочного теста

На одной доске 100 агентов с интервалом 20 секунд уложились в целевую
секунду. При 500 агентах с интервалом в минуту перенос занимал до 109 мс
для 95% запросов. При более частой записи на 20 и 50 досках p95 переноса
вырос до 5,09 и 9,70 с. Удвоение числа агентов не повысило число завершённых
циклов. Все 500 одновременных чтений большой доски прошли, но p95 составил
2,71 с при цели 0,5 с. Все 3 000 SSE-подключений остались открытыми десять
минут. Максимальный замер памяти процесса API составил 382 МиБ.

Начните с [требований к установке](SELF-HOSTING.md#prerequisites) и профилей
PR и C на своих данных. При задержках ограничьте число одновременных записей
и распределите их по времени. Учитывайте память БД, Redis, MCP и журнала.
Помимо вложений и резервных копий оставьте место для роста PostgreSQL.
Ротация десяти файлов по 100 МиБ относится только к журналу.

Генератор работал на том же хосте, лимиты одного тестового аккаунта подняты.
Для подтверждения ёмкости нужен повтор на выделенном стенде со штатными
лимитами, отдельным генератором, замерами MCP, процессора БД, очередей и
доставки событий. До профилирования сохраняем текущую архитектуру
по [решению 200.15](TASK-200-agent-scale-performance.md).
