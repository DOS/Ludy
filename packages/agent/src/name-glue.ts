// SPDX-License-Identifier: AGPL-3.0-only
// Where a name starts inside a word, for the checks that tell a name the model wrote from a name the facts hold (#9114): an upper-case letter that follows a lower-case letter, a letter with no case (a
// modifier letter such as U+02BC, a tatweel, a Chinese character), a titlecase letter or a digit ("chịHùng", "ʼHùng", "ـHùng", "中Hùng", "2Hùng"). The name is a word of its own, so a caseless prefix cannot hide it
// from the rule that a name must be written with a capital in the cited text. An upper-case letter after an upper-case one starts nothing ("VAT"). Kept outside the member-Vy folder so that the older guards of
// the package (the meeting brief, the CRM follow-up) can use it without importing the member-Vy entry, which only the kernel's wiring may do.
export const NAME_GLUE = /(?<=[\p{Ll}\p{Lm}\p{Lo}\p{Lt}\p{N}])(?=\p{Lu})/u;
