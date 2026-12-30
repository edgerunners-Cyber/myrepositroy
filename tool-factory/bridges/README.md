# External workflow bridges

These fixed Python scripts connect legacy planning rules to the tool factory.

- `listing_plan.py`: reads Excel `.xlsx/.xlsm` input tables through the legacy table parser,
  merges product rows, extracts image artifacts, and returns normalized products.
- `tap_plan.py`: reads pid input, reuses known campaign/cipher snapshots, and
  returns one-product plan candidates.

Neither bridge obtains credentials, refreshes tokens, sends external requests, or
executes external writes. The runtime blocks proxy variables and validates the
result envelope, input hash, size, and forbidden credential fields.

Listing scope resolution:

- `Shop Code` may be present per product row for multi-store tables.
- `--shop-code=<code>` supplies one batch-level code for a single-store table.
- If both are present they must match.
- The code must belong to DEC-0020's approved 26-store scope.
- A row is blocked when its code has no verified runtime profile. The bridge never
  guesses a store, cipher, currency, or warehouse.

Runtime prerequisites:

```text
Python 3.9+
openpyxl
Pillow
```

Set `TIKTOK_SHOP_EXTERNAL_PYTHON` to a trusted Python executable, or place it at
`D:\codex\app-data\tiktok-shop-platform\tools\python\python.exe`.
