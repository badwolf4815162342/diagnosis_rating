# Holistic judging app (project A04)

A small static web page where the holistic judges rate the 24 diagnoses (1–5 + short reasoning).
The page is hosted on GitHub Pages and contains **no data and no login codes**. Everything lives in a
private Google Sheet that the page talks to through a Google Apps Script web app.

## Files
- `index.html`, `style.css`, `app.js`, `config.js` – the web page (these go to GitHub)
- `apps-script/Code.gs` – the backend script (pasted into the Google Sheet, not needed on GitHub)

## Setup
1. **Google Sheet.** Create a new Google Sheet with four tabs named exactly `judges`, `videos`, `diagnoses`, `ratings`.
   In each tab use File ▸ Import ▸ Upload the matching CSV from `Downloads/holistic-app-sheets/`
   and choose "Replace current sheet". Keep the tab names exact.
2. **Backend.** In the sheet: Extensions ▸ Apps Script. Delete the sample code, paste in `apps-script/Code.gs`, save.
   Then Deploy ▸ New deployment ▸ type "Web app", Execute as: **Me**, Who has access: **Anyone**. Authorize
   when asked and copy the web app URL (ends in `/exec`).
3. **Config.** Open `config.js` and paste the URL between the quotes of `API_URL`.
4. **GitHub.** Create a GitHub repository and upload `index.html`, `style.css`, `app.js`, `config.js`
   (never any CSV). Then Settings ▸ Pages ▸ Deploy from branch `main`, folder `/ (root)`.
   After a minute the page is online at `https://<your-user>.github.io/<repo>/`.
5. **Test.** Log in with `test-diag1`, rate a few diagnoses, reload, check that everything is restored and that rows
   appear in the `ratings` tab. Afterwards delete the test rows in `ratings` and set the test codes to
   `active = no` in `judges`.
6. **Export.** Open the `ratings` tab ▸ File ▸ Download ▸ Comma-separated values (.csv).

## Good to know
- Judges: add or deactivate codes in the `judges` tab at any time (no redeploy needed). Same for diagnoses and videos.
- Changed `Code.gs`? Use Deploy ▸ Manage deployments ▸ edit (pencil) ▸ Version: New version ▸ Deploy.
  The URL stays the same. (A "New deployment" would create a new URL.)
- `ratings` holds one row per code and diagnosis; saving again updates the row, it never duplicates.
- Without an `API_URL` the page runs in a local test mode (badge "Testmodus", code `test-diag1`, fake data).
  To try it locally, run `python3 -m http.server` in this folder and open http://localhost:8000.
- Video links ending in `.mp4`, `.mov` or `.webm` are played inside the page; there is always an
  "Video in neuem Tab öffnen" button as a fallback (some hosts block embedding).
- The repository is public, so the judges' codes must only live in the Google Sheet.

## Rubric rating mode (second mode)
The same page also serves the rubric rating. A code that is listed in the `rubric_coders` tab opens the
rubric mode instead of the holistic mode (codes are looked up in `judges` first, then in `rubric_coders`).
The rubric texts and the diagnoses live **only in the Sheet** and are delivered through the API after login;
they are not part of this repository.

### Coding rounds
After login the coder picks one of three rounds (same people and codes for all three). The header shows the
round, and "Runde wechseln" leads back to the selection.

| Round | Diagnoses (`rubric_items.round`) | Rubric tab | Ratings tab | `rubric_coders` column |
|---|---|---|---|---|
| Pilot Coding I | `pilot` | `rubric_pilot1` | `rubric_ratings_pilot1` | `submitted_at_pilot1` |
| Pilot Coding II | `pilot` | `rubric_pilot2` | `rubric_ratings_pilot2` | `submitted_at_pilot2` |
| Final Coding | `final` | `rubric_final` | `rubric_ratings` | `submitted_at` |

### Sheet tabs
- `rubric_coders`: `code`, `label`, `coder`, `active` (and the `submitted_at*` columns, added automatically).
- `rubric_items`: the diagnoses per coder, with a column `round` = `pilot` or `final` (empty counts as `final`).
  Pilot diagnoses need a row for coder A **and** for coder B; `order` is the order within the round.
- `rubric_pilot1`, `rubric_pilot2`, `rubric_final`: same columns (`component`, `kind`, `key`, `label`, `text`,
  `example`). A missing or empty round tab falls back to a tab `rubric`.
- `rubric_ratings*`: one row per code and diagnosis (upserted). A missing tab is created with its header row
  on the first save.
- `videos` needs a `case_id` column. A case without a video link shows "Kein Video-Link hinterlegt".
- `participant_uid` and `shared` from `rubric_items` are never sent to the browser.

### Pilot Coding II
- Pilot diagnoses without a Pilot II rating are pre-filled with the coder's Pilot I rating when the round is
  opened, and saved to `rubric_ratings_pilot2`. Stored Pilot II ratings are never overwritten by this, and
  `rubric_ratings_pilot1` stays as it is. Start Pilot II only after Pilot I is finished: an item that was
  pre-filled from a half-done Pilot I rating is not updated again.
- Rubric rows that differ from `rubric_pilot1` are shown in red ("geändert" / "entfernt"), and the component
  gets a "Rubrik geändert" badge. This happens only in Pilot Coding II.
- Rows are matched by `component`, `kind`, `key` and their position among rows with the same three. Inserting
  or reordering rows with an empty `key` (rules, descriptions) in the middle therefore marks the following
  ones as changed too; add new rows at the end of their group.

### Updating
- Changed `Code.gs`? Create a new version of the deployment (Deploy ▸ Manage deployments ▸ edit ▸ Version:
  New version ▸ Deploy). Do this together with publishing the web page: the page refuses rubric logins
  against an older backend.
- Changed a rubric or diagnoses? No redeploy needed, coders just reload the page.

### Local test mode
Without an `API_URL` any code starting with `test-rubric` opens the rubric mode with short fake placeholder
rubrics, three fake pilot and four fake final diagnoses.
