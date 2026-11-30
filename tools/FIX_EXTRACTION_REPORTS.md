# Fixing extraction reports (occasional manual session)

Users flag recipes whose imported text came out weird via "Formatting
look wrong? Report it" on the recipe page (`extraction_reports` table,
`sql/add_extraction_reports.sql`). Nothing processes these
automatically, by design - Claude tokens are only spent when Daniel
starts a session and says something like "work through the extraction
reports".

Each report carries a `recipe_snapshot` of the stored text, so most
fixes need NO page fetch - the mangled formatting is right there in
the snapshot. For MISSING-content cases, `raw_ld_json` holds the
source page's raw ld+json blocks, re-fetched by the reporter's phone
at report time (device fetches pass the bot walls that block
servers). Only when that column is null does fixing require Daniel to
paste the page HTML into chat.

## Session flow

1. Daniel pulls the open reports in the dashboard and pastes them:

```sql
SELECT id, created_at, recipe_title, source_url,
       recipe_snapshot, raw_ld_json
FROM extraction_reports
WHERE status = 'open'
ORDER BY source_url, created_at;
```

2. For each report, Claude does BOTH halves:
   - **Fix the records**: produce the cleaned recipe JSON, then UPDATE
     SQL for `global_recipes` (title/ingredients/instructions) and the
     affected `user_recipes_v2.local_recipe_data`. For devices to
     ADOPT the repair, bump BOTH timestamps: the JSON `updatedAt`
     (epoch ms) AND the row's `updated_at` COLUMN (the sync merge in
     database.js compares `row.updated_at`, not the JSON - learned
     the hard way on the risotto fix). SQL goes in chat; Daniel runs
     it. The device picks it up on the next full app restart, unless
     the user edits that recipe locally first - a local edit after
     the fix timestamp wins and re-uploads the old text.
   - **Fix the method**: diagnose WHY `src/RecipeExtractor.js` (or the
     extract-recipe Edge Function, for photo scans) produced that
     output, and patch it so future imports of that site family come
     out clean. The report is a free test fixture - quote the failing
     input in the commit message or a code comment.

3. Close what got handled:

```sql
UPDATE extraction_reports SET status = 'fixed'
WHERE id IN ('...');
-- or 'dismissed' for reports that aren't real problems
```

## Output format: ONE compiled SQL block

Deliver every record fix for the whole session as a SINGLE block
Daniel pastes once: `begin;` ... all the UPDATEs ... the
extraction_reports closes ... `commit;`. Per-report snippets scattered
through the chat are the old way - don't. A commented header line
above each report's section (`-- report <id>: <title> - <what was
wrong>`) keeps the block reviewable before running.

Claude can also pull the open reports itself through the Supabase REST
proxy (same service-credential path used for duplicate diagnosis), so
step 1's paste is optional - only `raw_ld_json`-null missing-content
cases still need Daniel to paste page HTML.

## User reports carry what kind of problem

Since Oct 2026 the in-app report flow asks what is wrong before
sending, so `issue_note` on user reports reads `user: text`,
`user: image`, or `user: text, image`. Use it to aim the fix:
`image` means check the stored `image_url` (dead external host ->
point at a mirrored copy, see the Tuscan Chicken Skillet fix) rather
than hunting through ingredients. Reports older than that have
`issue_note` null - assume text.

For image reports, `recipe_snapshot.image_url` is the image the
REPORTER'S app was displaying (23 Oct 2026 builds onward; reports
filed by older builds lack it - look the stored image up by
source_url across global_recipes / user_recipes_v2 / legacy recipes
instead). Compare it against the ld+json's `image` and check
reachability; remember the Akamai rule - a URL this session cannot
fetch may still load on-device, so judge by host reputation (sndimg
etc.) and the mirror options, not only by a 403 here.

Image reports also carry a **fresh copy** (builds after 23 Oct 2026):
at report time the reporter's phone reads the photo the source page
names in its ld+json (`recipe_snapshot.source_image_url`), downloads it
through the current mirror chain, and uploads it to `recipe-images`
(`recipe_snapshot.fresh_image_url`). When that is set and the picture
is right, the record fix is just:

```sql
UPDATE global_recipes SET image_url = '<fresh_image_url>', updated_at = now()
WHERE id = '<global_recipe_id>';
-- and the same on legacy `recipes` rows WHERE image_url = '<old url>'
```

`fresh_image_url` null means every mirror method failed on the
reporter's device - fall back to the manual route above.

## Scan reports (photo-scanned recipes)

Scans can file reports too (since 30 Nov 2026): `issue_note` ends in
`(scan)` and `recipe_snapshot.source` is `'scan'`. Their `source_url`
is an app-minted internal URL - there is NO source page, no
`raw_ld_json`, and the image option is hidden (the photo is the
user's own). The snapshot of the stored text is the entire evidence,
and the fix is a direct cleanup of it:

- Clean the ingredients/instructions in place: merged lines, OCR
  artifacts, numbering baked into text, repeated items - the same
  formatting rules as web imports, minus any source to compare
  against. When the text is ambiguous, prefer leaving it over
  guessing; the user can edit their own copy.
- ALWAYS sanity-check the TITLE. Scans have shipped page headings as
  titles (real case: "Basic Ratio and Ingredients"). A title that is
  not a plausible dish name gets replaced with a short descriptive
  one derived from the ingredients and method.
- The method fix targets the **extract-recipe Edge Function prompt**
  (both PROMPT and TEXT_PROMPT carry a title rule), not
  RecipeExtractor.js - scans never touch the web extractor. A prompt
  change needs Daniel to redeploy:
  `npx supabase functions deploy extract-recipe`

## Auto-filed failure reports

Total extraction failures file themselves - `issue_note` starts with
`auto: extraction failed`, `recipe_title` is "Extraction failed" and
there is no snapshot. The interesting evidence is `raw_ld_json`:
- **Present** = the device could fetch the page but the parser lost -
  a real extractor bug with the failing input attached. Highest-value
  reports; fix the extractor (there is no record to repair - the user
  never got a recipe).
- **Null** = the device couldn't fetch the page either (bot wall,
  dead link, paywall). Usually dismiss, unless several users hit the
  same popular domain - then it's a fetch-strategy problem worth
  solving (see the WebView precedent for images).
Timeouts are NOT auto-filed (almost always the user's connection).

## Caption imports (Instagram)

Instagram imports run the post caption through the AI extractor and
keep no source text, and this session's network cannot reach
instagram.com. So reports carry the caption instead, in
`recipe_snapshot.source_caption` (builds after 26 Oct 2026): user
reports re-read it on the reporter's phone, and the "caption had no
extractable recipe" auto-report attaches the caption it failed on.
Compare the stored recipe against that. An auto no-recipe report
whose caption really has no recipe (recipe in comments, "link in
bio") is working as intended - dismiss it.
Same for a caption that lists ingredients but no method ("Comment
'recipe' and I'll send it") - an empty Instructions section is
faithful; the app warns "Ingredients Only" at import (30 Oct 2026).
Dismiss.

## Roundup pages

Gallery/listicle articles ("25 Lazy Dinner Recipes") hold an ld+json
ItemList of links and no Recipe. Since 26 Oct 2026 the extractor
recognizes them (countRoundupLinks), tells the user to open a recipe
from the article, and files NO report. An older-build auto-report for
such a page is not an importer bug - dismiss it.

## Judgment calls

- A grammar oddity that faithfully matches the SOURCE site is not an
  extraction bug - dismiss it (we quote sources, we don't edit them).
- Formatting artifacts (schema.org list quirks, HTML entities, merged
  section headings, numbering baked into text) are extraction bugs:
  fix both the records and the extractor.
- Several reports from one domain = prioritize the extractor fix over
  record cleanup; the parser fix is what makes reports converge to
  zero as the same popular sites recur.
- **Repeated ingredients**: sites that list an ingredient per usage
  point produce duplicate lines. Consolidate to one "TOTAL unit name,
  divided" line - UNLESS the list has subsections ("For the sauce"),
  where repeats across sections are intentional, or the lines differ
  in preparation ("sliced" vs "diced"). The extractor already does the
  conservative version automatically
  (consolidateDuplicateIngredients); a report means it missed a case -
  fix the record AND teach the consolidator the pattern.
