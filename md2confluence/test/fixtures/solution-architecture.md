---
confluence:
  pageId: "5521470001"
  spaceId: "5521440001"
  parentId: "5521440976"
  diagrams:
    mermaid-block-1.mmd:
      sha256: 0000000000000000000000000000000000000000000000000000000000000000
      revision: 2
---

# CPS Payments Solution Architecture

This document describes the runtime and design architecture of the CPS Payments batch integration.

Related documents:

- [Integration Specification](fo-batch-cps-payments-integration-spec.md)
- [Operations Runbook](fo-batch-cps-payments-operations-runbook.md)

---

## Runtime Components

- Azure Functions isolated worker (.NET net10.0, Functions v4).
- Function 1: TimerCPSFileProcessor for end-to-end file processing.
- Function 2: AvailabilityTestFunction for synthetic heartbeat checks.
- MediatR handlers for parsing, batch number creation, availability checks, and DMF packaging.
- RACWA Dynamics framework services for FinOps and CE clients, mapping services, and telemetry middleware.

---

## Storage and Paths

- Container: cars
- Inbound: `<env>/CPS/Inbound/`
- Archive: `<env>/CPS/Archive/`
- Error: `<env>/CPS/Error/`

---

## Concurrency Model

Before processing each file, an infinite blob lease is acquired.

- Lease acquired: process file.
- Lease not acquired (409): skip file and log that it is already leased.

---

## Processing Flow

```mermaid
flowchart TD
    A[Timer runs every 10 minutes] --> B[Scan Inbound folder]
    B --> C[Try to lock file using blob lease]
    C --> D{Lock acquired?}
    D -- No --> E[Skip file and log already leased]
    D -- Yes --> F{Filename starts with CPS_AP_INV_?}
    F -- No --> G[Fail and move file to Error]
    F -- Yes --> H[Parse and validate file]
    H --> I[Get FinOps Journal Batch Number]
    I --> J[Map and transform to FinOps output rows]
    J --> K[Create and submit DMF package]
    K --> L[Move file to Archive]
    K -->|error| M[Move file to Error]
```

Availability monitoring flow:

```mermaid
flowchart TD
    A[Timer runs every 5 minutes] --> B[Call Dynamics CE WhoAmI]
    B --> C{Success?}
    C -- Yes --> D[Track Availability Success]
    C -- No --> E[Track Exception and Availability Failure]
```

---

## Required Function App Settings

```appsettings
{
  "FUNCTIONS_WORKER_RUNTIME": "dotnet-isolated",
  "CarsStorage__BlobServiceUri": "https://<account>.blob.core.windows.net",
  "FinOps__ClientId": "@Microsoft.KeyVault(SecretUri=...)"
}
```

---

## Environment Matrix

| Environment | Timer Schedule | Alerts Enabled |
| ----------- | -------------- | -------------- |
| DEV         | manual         | no             |
| SIT         | `0 */10 * * * *` | yes          |
| PRD         | `0 */10 * * * *` | yes          |

Rollout checklist:

- [x] Terraform alerts deployed
- [ ] PRD lease dashboard reviewed

---

## Assumptions and Constraints

- Input files are PSV and follow strict record ordering (header before line, footer at file end).
- File processing is polling-based (every 10 minutes timer), not event-driven.
- Lease strategy uses infinite blob leases; operational intervention is required when leases are stuck.
- Move operation is implemented as copy then delete and does not explicitly wait for copy completion result.
- Only ITEM rows become output debit lines; TAX is reconciliation-only in current implementation.
- Mapping availability is mandatory for successful processing.
- Runtime currently targets .NET net10.0; validate platform support alignment with organisational hosting standards before production rollout.
- RunOnStartup = true is enabled on the main timer function, so processing can run immediately on host startup in addition to schedule.
