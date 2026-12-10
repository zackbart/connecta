# Sheets review

- `spreadsheets.getByDataFilter`, `values.batchGetByDataFilter` and `developerMetadata.search` are documented as reads without mutation despite using POST.
- The scorecard chart's `keyValueData` candidate is a cell-data range, not a secret.
