# Excel upload template → app → C4C

The TSS upload template (`Template_C4C_Standard / S4 Quote Excel Upload Template`, sheets **Standard Template** and **SAP Template**) is read
by the Import dialog (paste, `.xlsx` or `.csv`). Columns are matched by header name, ignoring case, spaces and punctuation
(`No.ofPicks` = `No. of picks`). The C4C property names are those of TSS's own upload flow (CPI iFlow `Quote_Item_creation_4`,
mapping `Mapc4c.mmap`); every one of them is configuration (`spec` / `create` in the field map, Connections tab) — a name C4C does not
know is a config change, not a code change.

| Template column | App field (where) | C4C item property written by Write Back |
|---|---|---|
| Line | Item (grid) | `ItemID` (create) |
| Alternative to Line | Alt. (grid) | `AlternativeToItemID` |
| Item Type (Product/Sample/Service/Tool/Kit or code) | Item type (grid) | `ProcessingTypeCode` |
| Price Break | Brk (grid) | `PriceBreakIndicator_KUT` |
| Product ID | Product (grid) | `ProductInternalID` |
| TSS Custom Item ID | TSS item ID (popup) | `ItemID_KUT` |
| Product Description | Description (popup) | — (C4C fills it) |
| Customer Part Number | Customer part no. (popup) | `ZProductBuyerID` |
| Quantity / Quantity UoM | Qty / UoM | `Quantity` / `QuantityMeasureUnitCode` |
| Cal. Margin, Item Margin % | Margin % (grid) — a typed margin prices the line | `ZMarginBI_KUT` |
| Price, Manual Price ZPRM | Price (grid) — a typed price wins over a margin | `MainPrice` |
| Cost amount, Manual Cost ZC4C | Cost (grid) — explicit manual cost | `CostAmountContent_KUT` (landed cost after calculation) |
| Price Currency / Cost Currency | currency of the line | `MainPriceCurrencyCode` / `CostAmountcurrencyCode_KUT` |
| Price Cost Unit | Per (grid) | checked against `MainPriceBaseQuantity` |
| No.ofPicks | Picks (popup) | `ZNumberOfPicks` |
| Additional Cost (code or text) | Addl. cost (popup) | `ZAddCost_KUT` (reset to 0 after calculation) |
| QuotedLeadTimeweeks | Quoted lead time (popup, MORE) | `QT_LEAD_TIME` |
| Easy Text to Print | Easy text (MORE) | `Text1_KUT` |
| MTO / MTSorMTC | flags (MORE) — only a ticked flag is written | `ZPriceAccept_KUT` / `ZLandedCost_KUT` |
| Product Category | Product category (popup) | not written (looked up from the product master) |
| Product Sub Category | Sub category (MORE) | `ProductSubCategoryInternalID_SDK` |
| Expected Annual Quantity | MORE | `ExpectedAnnualQuantitycontent_SDK` + unit `EA` |
| DimensionUOM, Length, InsideDia, Thickness, Width | MORE | `ItemDimensionUnit_SDK`, `Length_SDK`, `In_Diam_SDK`, `Thickness_SDK`, `Width_SDK` |
| OutsideDia | MORE | not sent (template: no matching C4C field yet) |
| NATO, MilitaryUse, InstitutionalApproval | MORE (checkboxes) | `NATO_SDK`, `Military_SDK`, `InstitutionalApproval_SDK` (TRUE only) |
| MatCode, MatType | MORE | `Mat_Code_SDK`, `MaterialTypecontent_SDK` (code before " - ") |
| QualityCharCode, LotSize, RequestedSupplierLevel, InitialSampling, SampleQuantity, ShoreHardness | MORE | `QualChcontent_SDK`, `LotSizecontent_SDK` (+`EA`), `RequestedSupplierLevelcontent_SDK`, `InitialSamplingcontent_SDK`, `SampleQuantitycontent_SDK` (+`EA`), `Shore_SDK` |
| Discount(%) | MORE | not sent (the upload flow does not send it either) |
| Supplier | Supplier ID (grid) | — (not a C4C item property) |
| "Not to Use", Line value, Won reason, Quantity Available | ignored | — |

Rules: a decimal comma is accepted; a value that is not a number in a numeric column stops the whole write-back **before** anything is
sent (named line + field). OPPORTUNITY items carry none of the MORE columns (the entity has no such properties).
