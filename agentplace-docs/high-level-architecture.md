# Rentee high-level architecture

Rentee is an independent mattress-shopping concept for the Agent Games Mattress & Sleep Stores track. It uses a curated, dated snapshot of public Saatva catalogue data and links customers to official product, showroom and help pages. It is not affiliated with or endorsed by Saatva.

## Runtime
- Agentplace conversation shell owns the chat stage, composer, history, navigation and voice.
- Agent instructions and the `.agent/skills/mattress-sleep-guide` skill define the shopping workflow and guardrails.
- Server tools:
  - `searchSleepProducts`: preference-led shortlist, product detail and product comparison.
  - `suggestSleepAccessories`: accessory category links and bed-base reminders.
  - `prepareCustomerHandoff`: prepares a clearly labelled enquiry draft and directs the shopper to an official next-step URL; does not submit or persist the enquiry.
- A2UI surface contracts are in `agent-dev-server/src/surfaces/`.
- React renderers are in `agent-dev-client/src/app/agent/surfaces/`.
- The built-in Form surface stages shopper-provided details into the existing conversation composer; it is not a retailer submission form.

## Product journey
1. Collect sleep position, preferred feel, hot-sleeper preference, budget, mattress size and bed-base type.
2. Search the curated catalogue and explain shortlist match reasons.
3. Display image-led product cards, details and side-by-side comparison.
4. Suggest accessory categories without asserting unverified compatibility or prices.
5. If requested, prepare an enquiry draft from the shopper's chosen details and explicit contact-sharing consent.
6. Direct the shopper to an official product page, showroom locator or help page to complete the next step.

## Source and integration boundaries
- Catalogue facts are based on public retailer pages and dated snapshots; not live inventory.
- No retailer API, cart, checkout, payments, account, order lookup, CRM, email handoff or appointment calendar is connected.
- A prepared enquiry is not a submitted lead. Rentee does not claim to submit a purchase or booking.
- Official links are the supported purchase and showroom handoff.

## Safety and trust
- Clearly disclose independent concept status and no affiliation.
- Do not invent current prices, ratings, stock, delivery dates or compatibility.
- Sleep-position matching is a discovery aid, not medical or ergonomic advice.
- No diagnosis, treatment or health-outcome claims.
- Request contact details only when a shopper asks to prepare an enquiry; include them only with explicit consent.
