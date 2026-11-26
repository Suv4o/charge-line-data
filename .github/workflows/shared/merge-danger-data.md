---
# charge-line-data's one-way doors, read by the review workflow. The merge gate (.github/gate/config/
# charge-line-data.json and lib.mjs) enforces them from the data itself: a new id, a removed id, a top-level change.
---

## The data's one-way doors

The server hands `main` to every app within the hour, and the apps keep a copy. These are one-way doors in
charge-line-data:

- **A new id** (a vehicle in `vehicles.json`, a network in `networks.json`) is permanent: the validator and the
  server refuse any id that disappears, because drivers' saved cars and networks point to it. A wrong addition can
  only be retired with `untilYear`. Blast radius: at least `contained`.
- **The schema version or the files' shape.**
- **Top-level settings** (`currency`, the fallback price `other`) reach every network at once: blast radius `wide`.

A corrected value on an existing entry (a price, a battery size, a range, a charging speed) is a two-way door: a
forward fix replaces it. One value of one entry is `tiny`; several values of one network or vehicle `contained`.
