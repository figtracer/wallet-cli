---
tempo-request: patch
---

`tempo request` now pays a Tempo charge whose challenge sets `methodDetails.memo` with that memo on the transfer, as the Tempo charge spec requires. Before, it always sent its own attribution memo, so a server that binds payments with its own memo rejected every payment. Upgraded mppx from 0.13.6 to 0.22.7, which restores this. With it, `tempo request` also skips a challenge that names `header="Authorization"` explicitly, as it already skipped other credential headers; a challenge that omits `header` pays as before.
