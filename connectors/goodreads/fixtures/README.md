# Goodreads fixtures

Everything here is invented. No file came from an account. The dates are from
before Goodreads opened, so none can be mistaken for a member's.

- `html/`: pages with the markup of the real ones (the print library list, the
  library sidebar, the profile, the account settings, the sign-in form and two
  notes pages) for member `90000001` and five invented books.
- `api/`: answers in the shape of Goodreads' book API for the same five books,
  and a book page with an unsigned, made-up token. The API and the print list
  name the same books, as the connector requires. `notes-list.json` lists one
  book that is in the library and one that is not.
- `scrubbed/pilot-real-shape/records/`: what the connector makes of the files
  above, one file per stream. `pilot-fixture.test.ts` checks each row.

The library pages cover: a rated and an unrated book; one and two authors; a
review with line breaks; private notes and none; two reading sessions, one with
only a start, one with only a finish and one with neither; full, month and year
dates and an `unknown` one; exclusive shelves, a custom one and tags; a last
page and a page past the end.

The notes pages cover: a highlight with a line break; a highlight with a shared
spoiler note; a note with no highlight; a highlight shown without its text; and
a location that is not a percentage. An item's `data-annotation-pair-id` is
`<highlight id>|-0-|<note id>`, URL-encoded, with either half empty.
