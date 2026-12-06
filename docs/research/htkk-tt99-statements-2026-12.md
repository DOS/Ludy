# Does HTKK carry the Circular 99 financial statement set? What the public pages say (#6767)

Status: **research, nothing built.** Read on 2026-12-06 from public pages only, through a page-reading tool and a search tool (the pages are Vietnamese; quotes are short and verbatim, the rest is a translation). Refs [#6767](https://github.com/DOS/Ludy/issues/6767), [#5187](https://github.com/DOS/Ludy/issues/5187) (the Circular 99 report maps), [#61](https://github.com/DOS/Ludy/issues/61) (what the accountant must confirm). A Vietnamese summary for the owner: [htkk-tt99-statements-2026-12.vi.md](htkk-tt99-statements-2026-12.vi.md).

How to read it: every fact has the page it came from. "Not found" means the pages I could read do not say, not that the answer is no. **No primary source was readable**: the tax authority's support page answers an automated reader with a human check, and the legal-text sites (thuvienphapluat.vn, vanban.chinhphu.vn) refuse it with 403. So the circular's own text and the HTKK release notes were not read; everything below is from secondary pages and says so.

## Answer in one line

**No source I could read says that HTKK carries the Circular 99 statement set (B01-DN, B02-DN, B03-DN, B09-DN) or publishes an XML schema for it. Slice (2), the export, is not planned. Slice (3), telling a Circular 99 entity what to do instead of a bare refusal, goes ahead** (the text is in the PR).

## What was found

| Question | Finding | Source (kind) |
|---|---|---|
| Latest HTKK releases | The support page of the General Department of Taxation lists the 5.6.x releases up to **5.6.7 of 2026-04-20** in a search result's title; the page itself could not be read, so releases after April are unknown. | [gdt.gov.vn, Hỗ trợ kê khai](https://gdt.gov.vn/wps/portal/home/hotrokekhai) (search result; page blocked for automated readers) |
| Does 5.6.6 carry Circular 99 forms? | **No mention.** It says "hoàn thiện báo cáo tài chính theo Thông tư 125/2011/TT-BTC" (the older set for entities that follow Circular 125/2011); Circular 99, 200 and 133 are not named, and no XML or XSD is mentioned. The page's title says 17/4/26 and its body says the version applies from 17/05/2026. | [dantaichinh.com, HTKK 5.6.6](https://www.dantaichinh.com/htkk-5-6-6) (secondary) |
| Forms of the Circular 99 annual set | B01-DN, B02-DN, B03-DN (direct and indirect method), B09-DN; B01-DNKLT, B02-DNKLT, B03-DNKLT, B09-DNKLT where the going-concern assumption is not met. The forms apply from the 2026 statements. | [AMIS MISA, Circular 99 forms](https://amis.misa.vn/251989/mau-bao-cao-tai-chinh-theo-thong-tu-99-2025-tt-btc/) (secondary; software vendor) |
| Deadline | The annual statements are compulsory and are submitted to the competent authority **within 90 days of the end of the annual accounting period**; interim statements and statements of other periods follow the related laws. For a calendar year 2026 that is 2027-03-31. Whether every type of business has 90 days is not checked: under the regime Circular 99 replaces (Circular 200/2014, Article 109, as the reviewer of this note recalled it, not read here) sole proprietorships and partnerships had 30 days. | [KPMG Vietnam, Circular 99 newsletter, Nov 2025](https://assets.kpmg.com/content/dam/kpmg/vn/pdf/2025/11/circular-99-vi.pdf) (secondary; the PDF text was extracted locally) |
| Recipients and channel | **Not found.** The KPMG note says "cơ quan có thẩm quyền" and does not name the tax authority or a portal. A search result says Article 26 of the circular sets the recipients but its text was not shown. | Not read |
| Appendix of the forms | The brief of #6767 says Appendix IV; no page I could read confirms the appendix number. | Not found |

## What Ludy says and does, given this

- The HTKK file stays Circular 133 only. A Circular 99 year is still refused (`STATEMENTS_HTKK_REGIME`), now with the next step in the message: the file does not exist yet, the statements are due 90 days after year end, and the statements Ludy already exports to Excel from the Statements screen hold the figures to key into the forms of the circular, with the accountant choosing the filing channel. The text claims nothing the pages above do not support: it names no portal and no appendix, says the deadline is "usually" 90 days and may differ by type of business, and asks the user to check the Excel figures with the accountant (B01 is a draft and B09 is not produced by Ludy).
- Nothing about the channel is guessed. Whether a Circular 99 entity files through HTKK, the eTax portal or another channel is the open question below.

## What a person must confirm (the owner or the accountant, #61; none of it blocks the safe default)

1. **Open the HTKK support page in a browser** and read the newest release notes: does any version after 5.6.7 add B01-DN, B02-DN, B03-DN, B09-DN, and is an XML template or schema downloadable? If yes, slice (2) is planned on that schema before any code.
2. **Read Article 26 and the forms appendix of Circular 99/2025/TT-BTC** on the Ministry of Finance's legal portal (the recipients and where the tax authority takes the statements).
3. **Ask the pilot accountant** how their Circular 99 clients will file the 2026 statements by 2027-03-31, and whether the 90 days holds for every type of business (sole proprietorships and partnerships had 30 days under Circular 200).

The refusal text is revisited when 1 or 2 is answered, and the issue stays open until the date has passed or the export exists.
