# Verify your installation against Shopify

After following the [integration guide](INTEGRATION.md), compare Flowxy with your own store before handing access to staff.

| Check | What to compare |
| --- | --- |
| Orders | Pick an accessible order in Shopify Admin. Match the exact order name, payment and fulfillment statuses, and visible tracking for each shipment. Try an unknown order name and confirm Flowxy reports it as missing. |
| Refund reply | Use an order with a recorded partial or full refund. Compare the draft with the payment history. Check that the draft stays editable and that any configured policy text is correct. |
| Returns analytics | Choose a month in the store timezone and count processed units on open or closed returns created during that month. Use the same parent-order access window as Flowxy. Compare totals, SKU ranks, and the separate missing SKU count. |
| Staff access | Sign in with your chosen username and password. Verify the sign-in form rejects a wrong password and that signing out takes you back to the form. |
| Nightly returns | Run the imported workflow manually and confirm the latest returns refresh in Settings. Check the first scheduled run in n8n. |
| Assistant automation | Submit a monthly returns question with the assistant workflow, then compare the result with the dashboard. Staff review draft responses before use. |

Use `npm test` for the automated suite and `npm run test:browser` for local Windows browser checks. Automated Shopify responses and staff credentials are isolated fixtures. Real store grants, tracking details, report counts, and the first scheduled run are verified during your installation.
