# BLS Table 7 fixture

`table7.txt` preserves CRLF endings and selected real rows from the Information
table, retrieved through the browser on 2026-10-12:
https://www.bls.gov/bdm/us_age_naics_51_table7.txt.
It includes the published `_` in the previous-year column at birth.
Tests append explicitly synthetic `_` and `N` survival-rate rows, malformed
observations, and out-of-range rates; they are not claimed to be BLS observations.
