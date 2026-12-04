---
{
  "name": "forms",
  "instructionsHeading": "Connection instructions"
}
---

## Finding forms and joining answers

The Forms API cannot list or search forms. Find the file through Drive, or use
the id after `/forms/d/` in its edit URL. The `/forms/d/e/…` responder link is
not a form id. A form id is also its Drive file id.

A form contains items; an item may ask one question, several grid questions,
or no question. Responses join by `questionId`, never by `itemId`. Named
response reads label answers with the current question titles in form order;
an answer to a deleted question has no title. A response may contain several
values or uploaded-file references for one question. File ids join to Drive.

## Reading complete responses

Responses and respondent emails can contain personal information. Filter and
aggregate in `execute_code`, returning named answers only when the task needs
them. `submittedAfter` is exclusive UTC. Google does not promise a stable response
snapshot. If a continuation fails `conflict`, restart without a cursor using the
original `submittedAfter` and reconcile by `responseId` for a complete scan.
Store an incremental watermark only after completing all pages. For a future run,
overlap the boundary with an earlier `submittedAfter` and reconcile repeats by
response id and submission time.

Large grids continue inside the same item: `questionsFrom` places the returned
rows. `omittedQuestionIds` identifies answers left out for size. Pass those ids in
small batches as `questionIds` to `get_response` for the same response. Check
`truncated` and `omittedQuestionIds` on each result; if one question still does
not fit, read the remaining cut text in Forms. The structural hatch exposes quiz grading and correct
answers, images, and option navigation that named projections omit. Temporary
image access destinations remain withheld.

<!-- when: writes -->
## Editing without losing structure

Read the form's current revision before editing. A stale revision refuses the
batch as `conflict`; re-read and rebuild the requested edit. A revision guards
concurrent changes and does not make a repeated write safe.

Creation sets only title and Drive file name. Google publishes the new form and
enables responses by default; set `unpublished: true` to keep it unpublished.
Add descriptions or questions afterward. `updateItem` can replace grading, images and section navigation;
read the full item through the hatch first and use a precise `updateMask`.
Item locations are indexes, while response answers use question ids.

Changes to an existing form’s publish settings, sharing, deleting forms, and watch administration are outside this
connection. Responses are read-only; no tool submits or deletes a response.
<!-- end -->
