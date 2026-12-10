# QuickBooks Online review

Intuit publishes no REST OpenAPI document, so the operations in this provider
are hand-declared from the primary sources below.

## Data model

- The [Intuit Java SDK XSDs](https://github.com/intuit/QuickBooks-V3-Java-SDK/tree/18ceebf026f65d98870276f67e1d11803bcacd81/ipp-v3-java-data/src/main/xsd) (Apache-2.0, [license](https://github.com/intuit/QuickBooks-V3-Java-SDK/blob/18ceebf026f65d98870276f67e1d11803bcacd81/LICENSE.txt)) describe entity identity, references, SyncToken and the report model, not HTTP routes. Their desktop-only fields do not establish Online availability. No SDK bytes are copied or redistributed.
- [Query language](https://developer.intuit.com/app/developer/qbo/docs/learn/explore-the-quickbooks-online-api/data-queries) and the [BillPayment reference](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/billpayment) define SQL-like query paging with `STARTPOSITION` and `MAXRESULTS`.
- The PHP SDK's [ReportService](https://github.com/intuit/QuickBooks-V3-PHP-SDK/blob/master/src/ReportService/ReportService.php) names `report_date`, `aging_method`, `start_date`, `end_date` and `accounting_method`. No currency override is documented.
- The [Postman workspace](https://www.postman.com/intuit-developer/intuit-developer-quickbooks-online-accounting-api/overview) confirms the `com.intuit.quickbooks.accounting` scope and the reviewed entities and reports.
- Some developer pages serve unauthenticated fetches only a JavaScript shell; the [complete documentation feed](https://static.developer.intuit.com/v2/llms-full.txt) carries the same text.

## OAuth

- [Discovery](https://developer.intuit.com/.well-known/openid_configuration) gives authorization at `https://appcenter.intuit.com/connect/oauth2` and tokens at `https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer`, and advertises no PKCE; the confidential-client flow uses Basic auth.
- Access tokens last one hour ([OAuth 2.0](https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/oauth-2.0)). Refresh tokens need use every 100 days and stop after five years regardless of rotation ([refresh policy](https://medium.com/intuitdev/important-changes-to-refresh-token-policy-8443779d40db)).
- Intuit may return the same refresh token across refreshes ([SDK authorization guide](https://github.com/intuit/QuickBooks-V3-PHP-SDK/blob/master/docs/_sources/authorization.rst.txt)); always persist the latest one.
- Revocation is a Basic-authenticated JSON POST of `token` to the discovery revocation URL ([OAuth client](https://github.com/intuit/oauth-jsclient/blob/master/src/OAuthClient.js)).

## Versions, reports and limits

- Minor versions 1–74 are ignored from 2025-08-01, so requests send 75 ([announcement](https://medium.com/intuitdev/changes-to-our-accounting-api-that-may-impact-your-application-c330bd1a06f5)).
- Modernized report responses can reorder rows, add section types and leave values blank, so no metric occupies a fixed column ([report migration](https://medium.com/intuitdev/upcoming-changes-to-reports-apis-5083ec9aadce)).
- 500 requests per minute per company, 10 per second per company and app, and a 60-second wait after 429 ([limits](https://static.developer.intuit.com/output_html/qbo/docs/learn/limits-and-throttles.html)).

## Writes

- `requestid` is a query parameter unique per realm, at most 50 characters outside batch; Intuit answers a repeat of the same content and ID with the original response, for no documented retention period ([request ID](https://developer.intuit.com/app/developer/qbo/docs/learn/learn-basic-field-definitions#request-id)).
- `sparse: true` changes only supplied fields ([sparse updates](https://developer.intuit.com/app/developer/qbo/docs/learn/explore-the-quickbooks-online-api), [PHP synchronous calls](https://developer.intuit.com/app/developer/qbo/docs/develop/sdks-and-samples-collections/php/synchronous-calls)); a full update clears omitted writable fields.
- Fault 5010 is a stale SyncToken and 6240 a duplicate name; DisplayName is unique across Customer, Vendor and Employee ([common errors](https://developer.intuit.com/app/developer/qbo/docs/develop/troubleshooting/handling-common-errors)).
- Field evidence for customer create, sparse update and invoice create: the PHP SDK [samples](https://github.com/intuit/QuickBooks-V3-PHP-SDK/tree/8bf471f08c39dffc4851f4d0714d43366a1ae857/src/_Samples) and [IPPInvoice](https://github.com/intuit/QuickBooks-V3-PHP-SDK/blob/8bf471f08c39dffc4851f4d0714d43366a1ae857/src/Data/IPPInvoice.php), the [invoice workflow](https://developer.intuit.com/app/developer/qbo/docs/workflows/create-an-invoice), [REST features](https://developer.intuit.com/app/developer/qbo/docs/learn/rest-api-features), [multicurrency](https://developer.intuit.com/app/developer/qbo/docs/workflows/manage-multiple-currencies) and [sales order invoices](https://developer.intuit.com/app/developer/qbo/docs/workflows/manage-sales-orders/use-cases). DocNumber holds 21 characters or `AUTO_GENERATE`.

## Invoice email

- US imported-invoice autosend requires Payments activation, a customer email, the company opt-in "Automatically send imported invoices", online card or ACH acceptance, and `EmailStatus: NeedToSend` with `BillEmail` ([configure invoice autosend](https://developer.intuit.com/app/developer/qbo/docs/develop/basic-implementations/basic-invoicing-implementation#configure-invoice-autosend), announced in the [release notes](https://developer.intuit.com/app/developer/qbo/docs/release-notes/general-release-notes)).
- Creation sends `NotSet`, every payment flag false and no email fields, so it removes those prerequisites. That is our inference; Intuit gives no no-email guarantee.
- No source gives an update-specific no-email guarantee for send-ready invoices ([Invoice reference](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/invoice)). `update_unsent_invoice` therefore edits only DocNumber, and only on invoices with `NotSet`, no DeliveryInfo and every payment flag false.
- [Invoice reminders](https://quickbooks.intuit.com/learn-support/en-us/help-article/invoicing/send-invoice-reminders-automatically-manually/L84cQjpxo_US_en_US) are scheduled from DueDate for unpaid invoices already emailed, so date edits stay excluded.
