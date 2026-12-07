# Rentee frontend architecture — Mattress & Sleep

Keep the Agentplace conversation stage as the shell. Render response content through registered A2UI surfaces only.

## Surface mapping
- RenteeMissionStory: independent concept and guided-shopping storyboard.
- RenteeMattressResults: image-led mattress shortlist cards.
- RenteeMattressDetail: single mattress detail with official product handoff.
- RenteeMattressComparison: aligned product comparison.
- RenteeAccessoryGuide: accessory category guide.
- RenteeShowroomGuide: showroom and purchase next-step guide.
- RenteePromptSuggestions: contextual prompts that submit through the existing conversation flow.

Server contracts and client renderers must use matching component IDs and exact property shapes. All surfaces retain contextual prompt suggestions. Do not add a second composer.

## Data authority
The server catalogue is a dated snapshot of public Saatva catalogue facts. Render only returned product facts and links. Starting prices are reference snapshots, not guaranteed live prices. Accessory categories link to official product category pages and do not assert compatibility or price.

## Customer journey
Collect preferences conversationally, call searchSleepProducts, present a shortlist, inspect/compare selected product IDs, suggest accessory categories, then use the built-in Form surface only when a shopper asks to prepare an enquiry. Explain that the form response becomes part of the conversation and is not sent to the retailer. Call prepareCustomerHandoff to prepare an enquiry draft and return an official product, showroom or help URL. The customer submits any enquiry or purchase directly with the retailer.

## Integration boundary
No retailer checkout, appointment booking, CRM, payment or lead-submission integration exists. Never label a prepared enquiry draft as a submitted lead.
