'use strict';

// Default terms for new quotes (page 2 of the PDF). Each quote keeps its own
// copy, so changing these later never changes a quote already sent.
//
// Format: "## HEADING" starts a numbered section, "- " starts a bullet,
// **bold** marks bold text. {{tokens}} are filled in from the quote.

const DEFAULT_TERMS = `## Acceptance
This quote becomes an agreement once the customer signs below. Design work starts after signing; fabrication starts once the parts payment clears.

## Payment schedule
- **Build fee:** {{buildFeeTerms}}
- **{{partsLabel}} ({{partsTotal}})** are due before any parts are ordered. Nothing is ordered until this payment clears.
- **Outbound shipping** is invoiced at completion and must be paid before the lights ship.
- **Accepted payment methods:** Venmo (preferred) or PayPal. Payments made by PayPal add a 3.5% processing fee to cover PayPal's charges (for example, {{partsPayPalFee}} on the parts payment). Venmo payments have no added fee.

## Parts at cost
Parts and materials are billed at actual cost with no markup. Receipts are available on request. If actual costs come in lower than quoted, the difference is credited or refunded. If any item will cost more than 10% over its quoted price, the customer will be asked to approve the change before it is purchased.

## Design approval & revisions
The customer will receive design renders to approve before fabrication starts. Up to two rounds of revisions are included. Changes requested after the design is approved, or beyond two rounds, will be quoted before any work is done.

## Cancellation & refunds
- **Before parts are ordered:** either party may cancel at no cost.
- **After parts are ordered:** parts payments are non-refundable. Parts already bought belong to the customer and will be shipped to them at their cost, or refunded if the vendor accepts a return (less any restocking fees).
- **If Gil's Customs cannot complete the build,** the customer receives a refund of any unspent funds, plus any parts already bought.

## Timeline
The estimated lead time is shown on page 1 and starts once the parts payment clears. It is an estimate, not a guarantee. Lead times from vendors, print services and shipping can cause delays. The customer will be kept updated on progress and on any delays.

## Custom, hand-built product
These lights are custom-built by hand and are not OEM parts. Small variations in finish, plating and fitment are normal.

## Warranty
- **Free 90-day warranty:** covers craftsmanship and manufacturing defects for 90 days from delivery. Covered defects are repaired or replaced.
- **Optional 1-year extended warranty ({{extendedWarranty}}, 75% of the parts cost):** adds part failure (parts Gil's Customs sourced) to the same coverage for 1 year from delivery, for the original buyer. It must be added before the lights ship.
- **Claims:** send photos or video first. The customer pays to ship the lights in; Gil's Customs pays to ship covered repairs back. Discontinued parts get equal or better replacements.
- **Not covered:** theft; accidents (collisions, debris, impacts, fire, flood); improper installation (wiring errors, wrong or missing fuse, damaged seals); misuse; normal wear (lens hazing, scratches, finish aging); customer-supplied parts; removal, reinstall or downtime costs.
- **Misuse** means use they weren't built for: wrong power, wiring or controller, or no supplied harness or fuse; opening, modifying or repairing them without first checking with Gil's Customs (following its repair instructions is fine); painting, tinting or coating them; pressure-washing into seams or submerging them; or running them beyond the given specs.

## Off-road use only & installation
**These lights are sold for off-road, show, and display use only.** They are not DOT/SAE certified and are not intended for use on public roads. If the customer chooses to use them on the road, they do so at their own risk; Gil's Customs is not responsible for any tickets, fines, failed inspections, or other legal consequences. Installation is not included, and the customer is responsible for proper installation.

## Shipping & damage
Finished lights ship insured. Shipping damage must be reported with photos within 48 hours of delivery so a claim can be filed with the carrier.

## Design ownership & media
The customer owns the finished lights. The CAD files, PCB designs and firmware stay the property of Gil's Customs. Gil's Customs may photograph, film, and post the build on its website and social media.

## Unresponsive customer
If the customer does not respond for 60 days while an approval or payment is needed, the project may be treated as cancelled under section 5. Finished lights not paid for within 60 days of completion may be kept by Gil's Customs.`;

const DEFAULT_PAYMENT_NOTE = 'Venmo (preferred) or PayPal (+3.5% fee)';
const DEFAULT_FOOTNOTE = 'Parts are billed at cost with no markup. Outbound shipping is billed separately. See Terms on page 2.';

module.exports = { DEFAULT_TERMS, DEFAULT_PAYMENT_NOTE, DEFAULT_FOOTNOTE };
