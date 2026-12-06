# VietQR bank BINs: sourced list, 2026-12-06

Refs #6709 (slice 2) and #2535. Owner decision 2026-11-21: research the public sources ourselves instead of waiting for the accountant. This note records what the QR code in the payment reminder mail relies on, and what it does not.

## What a BIN is used for

The VietQR transfer code (EMVCo, NAPAS 247, `QRIBFTTA`) names the receiving bank by a 6-digit number in field 38, sub-field 01, the "BNB ID". A wrong number sends the customer's transfer to the wrong bank, so a BIN is never written from memory (AGENTS.md, `packages/l10n-vn/src/banks.ts`). A bank without a verified BIN gets no QR: the mail still prints the account and the transfer note.

## Sources

- **FP**: State Bank of Vietnam, "List of Bank Identification Numbers by December 31, 2023", attached to Document 1589/NHNN-TT of 05/03/2024, at https://sbv.gov.vn/vi/w/bank-identification-numbers (copy: https://sbv.gov.vn/vi/w/sbv622219). 56 rows. First party. Read 2026-12-06 by the Accounting PO through two independent fetches that agreed on all 56 rows, and read again the same day by the worker who made this change (all 36 BINs below are rows of it, with the matching bank name).
- **VQRIO**: https://api.vietqr.io/v2/banks, read 2026-12-06 (HTTP 200, 76 banks). Secondary: run by a company, not by NAPAS. It carries a `transferSupported` flag per bank and its own bank codes (for example `ICB` for VietinBank), so it was matched on the BIN number, not on the code.
- **Checked again by the worker on 2026-12-06** (not only taken from the PO's research): the VietQR list was fetched (HTTP 200, 76 banks) and all 36 BINs below were matched by BIN number, 36 of 36 present with `transferSupported = 1`; the seven banks left out for that reason read 0 there; CIMB reads 422589 there. The SBV page was read through a second tool (the first-party site answers a plain `curl` with 403): 56 rows, all 36 BINs are among them with the matching bank name.
- **Blocked or without a list**: vietqr.net is blocked from the research environment. NAPAS (napas.com.vn) publishes logos only, no BIN list.

## Caveat

The SBV list holds card-issuer BINs. No reachable first-party page states that they equal the VietQR field 38/01 BNB ID. The two sources agree for the banks below, and the PO's earlier comparison found them equal for 44 of the 45 banks in both lists (the exception is CIMB, below). Treat the BINs as "first-party SBV card BIN list, cross-checked", not as a NAPAS statement. If a bank's app rejects a code, the fix is to drop that bank's BIN (one line), never to guess another.

## Rule

`napasBin` is set only where FP and VQRIO agree on the BIN and VQRIO marks the bank transfer-supported (`transferSupported = 1`). The 36 rows that qualify:

| Code | Bank (as in banks.ts) | BIN | FP row | VQRIO code | VQRIO transferSupported |
|---|---|---|---|---|---|
| AGRIBANK | Agribank | 970405 | 3 | VBA | 1 |
| BIDV | BIDV | 970418 | 13 | BIDV | 1 |
| VCB | Vietcombank | 970436 | 29 | VCB | 1 |
| CTG | VietinBank | 970415 | 11 | ICB | 1 |
| COOPBANK | Co-opBank | 970446 | 38 | COOPBANK | 1 |
| ABB | ABBANK | 970425 | 19 | ABB | 1 |
| ACB | ACB | 970416 | 12 | ACB | 1 |
| BAB | BacABank | 970409 | 7 | BAB | 1 |
| BVB | BaoVietBank | 970438 | 31 | BVB | 1 |
| CBB | CBBank | 970444 | 37 | CBB | 1 |
| EIB | Eximbank | 970431 | 25 | EIB | 1 |
| HDB | HDBank | 970437 | 30 | HDB | 1 |
| KLB | KienlongBank | 970452 | 41 | KLB | 1 |
| LPB | LPBank | 970449 | 40 | LPB | 1 |
| MBB | MB | 970422 | 16 | MB | 1 |
| MSB | MSB | 970426 | 20 | MSB | 1 |
| NAB | Nam A Bank | 970428 | 22 | NAB | 1 |
| NCB | NCB | 970419 | 14 | NCB | 1 |
| OCB | OCB | 970448 | 39 | OCB | 1 |
| OJB | OceanBank | 970414 | 10 | MBV | 1 |
| PGB | PG Bank | 970430 | 24 | PGB | 1 |
| PVCB | PVcomBank | 970412 | 9 | PVCB | 1 |
| SCB | SCB | 970429 | 23 | SCB | 1 |
| SGB | Saigonbank | 970400 | 1 | SGICB | 1 |
| SHB | SHB | 970443 | 36 | SHB | 1 |
| SSB | SeABank | 970440 | 33 | SEAB | 1 |
| STB | Sacombank | 970403 | 2 | STB | 1 |
| TCB | Techcombank | 970407 | 5 | TCB | 1 |
| TPB | TPBank | 970423 | 17 | TPB | 1 |
| VAB | VietABank | 970427 | 21 | VAB | 1 |
| VCCB | BVBank | 970454 | 42 | VCCB | 1 |
| VIB | VIB | 970441 | 34 | VIB | 1 |
| VPB | VPBank | 970432 | 26 | VPB | 1 |
| IVB | Indovina Bank | 970434 | 28 | IVB | 1 |
| SHBVN | Shinhan Bank | 970424 | 18 | SHBVN | 1 |
| WOO | Woori Bank | 970457 | 45 | WVN | 1 |

## Left without a BIN

| Bank | Reason |
|---|---|
| CIMB | Conflict: FP lists 970459, VQRIO lists 422589. No agreement, so none is used. |
| VBSP (NHCSXH) | Secondary source only: VQRIO lists it (999888, transferSupported 0); the SBV list has no row. |
| CAKE | Secondary source only (546034 in VQRIO, a digital brand of VPBank); the SBV list has no row. |
| UBANK | Secondary source only (546035 in VQRIO under the code `Ubank`, a digital brand of VPBank); the SBV list has no row. |
| TIMO | Secondary source only (963388 in VQRIO); the SBV list has no row. |
| HSBC | Secondary source only (458761 in VQRIO, transferSupported 0); the SBV list has no row. |
| ANZVL | In no source: neither list has it, so the row may be obsolete. |

FP and VQRIO agree on the BIN of these seven, but VQRIO marks them not transfer-supported, so they get none:

| Code | Bank (as in banks.ts) | BIN | FP row | VQRIO code | VQRIO transferSupported |
|---|---|---|---|---|---|
| DAB | DongA Bank | 970406 | 4 | Vikki | 0 |
| GPB | GPBank | 970408 | 6 | GPB | 0 |
| HLBVN | Hong Leong Bank | 970442 | 35 | HLBVN | 0 |
| PBVN | Public Bank | 970439 | 32 | PBVN | 0 |
| SCVN | Standard Chartered | 970410 | 8 | SCVN | 0 |
| UOB | UOB | 970458 | 46 | UOB | 0 |
| VRB | VRB | 970421 | 15 | VRB | 0 |

## How the QR turns on

The reminder mail carries a QR only when the receiving account has a bank recorded (Settings, #6727) and that bank has a BIN here, the book is in VND and no invoice is in a foreign currency. Everything else stays as before: no QR, the transfer note printed. The image is drawn in the worker from the payload as a PNG attachment, with no hosted QR service. A test decodes the generated PNG with a QR decoder (jsQR 1.4.0, a dev dependency of `packages/l10n-vn` only) and checks that it reads back as exactly the payload with a valid CRC-16.

The BINs are kept in their own map, `VN_BANK_BINS` in `packages/l10n-vn/src/banks.ts`, and only the reminder reads it. `VnBank.napasBin`, which the e-sign deposit QR reads, stays unset for every bank, so no QR goes live in the e-sign flow without the Sign line's own review (Accounting PO decision 2026-12-06). Unifying the two is a follow-up for that line.

## Not verified

No bank's app was used to scan a generated code. The first real transfer from a reminder is the check that is still missing; until then the caveat above stands.
