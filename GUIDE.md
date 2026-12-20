# GUIDE — SOW 00/14/01: The Phone and Chatter

Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

---

## Page 1 — Operator Guide (Lotus AI Works Staff)

### Prerequisites
- Sign in (or use an operator account configured in `OPERATOR_USER_IDS` / `OPERATOR_EMAILS`).
- Set `PHONE_OPERATOR_TOKEN` (a valid Supabase JWT for an operator) or `OPERATOR_EMAIL` + `OPERATOR_PASSWORD` in your shell before running `npm run phone`.

### Step-by-Step Workflow
1. **Wait for the customer to connect their Telnyx account** via the Workshop UI (`PUT /tools/phone/account`). List connected customers:
   ```bash
   npm run phone -- customers
   ```
   Copy the target `customer_guid` (and verify `phone_guid` is `(none)`). Keys and personal phone numbers are never shown to operators.
2. **Set up the customer's Phone** using their business JSON and Phone Template JSON:
   ```bash
   npm run phone -- set-up --customer <customer_guid> --business specs/marigold-tailors.business.json --template specs/marigold-tailors.phone-template.json
   ```
   The command validates both files against `specs/business.schema.json` and `specs/phone-template.schema.json`, starts the 9 idempotent set-up steps (`check`, `store-business`, `register-template`, `order-number`, `create-receptionist`, `assign-number`, `make-event`, `register-phone`, `finish`), polls until `running` or `failed`, and prints the Phone GUID and assigned phone number.
   - *Area-code note*: If exact US area code inventory is empty on Telnyx, the Service automatically retries with `best_effort=true` and assigns an active nearby overlay number cleanly.
   - *Resume on failure*: If a step fails mid-way (for example a temporary Calnode outage at `make-event`), re-run `set-up` with `--key <same-idempotency-key>` (printed in failure output) to resume from the failed step without ordering a second number.
3. **Inspect the live Report**:
   ```bash
   npm run phone -- report <phone_guid>
   ```
   Confirm `number.in_account`, `number.on_receptionist`, `assistant.in_account`, `assistant.recording_off`, and `calendar.exists` are all `true`.
4. **Wait for the customer to connect WhatsApp** in their Telnyx portal (`chatter.whatsapp_connected: true` in `report`). Operators must **never** ask the customer for their Telnyx key or WhatsApp 2FA verification code.
5. **Switch Chatter ON** once `chatter.whatsapp_connected` is `true`:
   ```bash
   npm run phone -- chatter-on <phone_guid>
   ```
   Re-run `npm run phone -- report <phone_guid>` and verify `chatter.status: "on"` and `chatter.messages_reach_service: true`.
6. **Switch Chatter OFF or Remove Phone** when requested:
   ```bash
   npm run phone -- chatter-off <phone_guid>
   npm run phone -- remove <phone_guid>
   ```
   `remove` switches Chatter off, unassigns the Telnyx number (leaving the number and WhatsApp link untouched in the customer's account), deletes the Telnyx assistant and Calnode event, saves a final snapshot report, and erases the customer's stored Telnyx key, transfer numbers, and test callers (only Phones that never reached `running` keep those so set-up can be retried).

---

## Page 2 — Tester Guide (Playing the Simulated Customer)

### Prerequisites
- A verified, funded Telnyx account of your own (with an API v2 Key and Ed25519 Public Key enabled in Telnyx Mission Control).
- At least one SMS/WhatsApp test phone (e.g., an agreed test caller number) and your own Facebook/Meta login for Telnyx WhatsApp Embedded Signup.
- Never use Lotus AI Works's front-desk account or `+1 363-222-1757` for customer Phone tests.

### Step-by-Step Testing Checklist
1. **Connect Your Telnyx Account**:
   - Sign in to the Workshop UI as the Customer account. On the **Phone & Chatter** tab:
     - Enter your **Telnyx API v2 Key** (encrypted immediately, never echoed back or stored in chat/logs).
     - Add **Agreed Test Callers** (`+E.164` numbers you own/agreed to test with, e.g. `+1...`).
     - Optionally add **Transfer People** matching IDs in the Template (`owner`, `bookkeeper`, etc. -> real test phone numbers).
     - Check **I agree that Phone set-up orders a telephone number...** and click **Save Connected Account**.
2. **Wait for Operator Set-Up**:
   - Hand your `customer_guid` (shown under **Signed-In Account**) to the operator. Once set-up completes, click **Refresh** to see your new **Phone number** (`+1...`), `status: running`, and **Report**.
3. **Connect WhatsApp Business Account**:
   - Open your Telnyx Portal → **Messaging** → **WhatsApp** → **Embedded Signup**.
   - Sign in to Meta/Facebook, pick or create a WhatsApp Business Account, enter the Phone's new number (`+1...`), and choose **Text message (SMS)** verification.
   - Click **Read WhatsApp Code** in the Workshop UI (available only to you, for 10 minutes after the SMS arrives) and enter that 4–8 digit code into Meta's pop-up.
   - Wait until **Check WhatsApp Status** shows `whatsapp_connected: true`, then ask the operator to run **Switch Chatter On**.
4. **Test Voice & Chatter Behaviour**:
   - **Voice call**: From an agreed test caller, call your Phone's number. Confirm the AI greeting discloses it is an AI, answers only from the business facts, offers Calnode booking (for the Phone's own event slug such as `first-fitting` or `first-meeting`), and transfers to `owner` / `bookkeeper` when asked. Calls from non-test numbers are politely refused.
   - **WhatsApp Chatter**: Message your Phone's number from a test caller on WhatsApp:
     - First reply includes the Template's `chatter.opening` once. Second reply in the same chat continues the thread without repeating the opening.
     - Ask to book an appointment or transfer to a person: Chatter refuses booking/transfer in WhatsApp and directs you to call.
     - Send an image/audio/non-text message: Chatter replies with `chatter.text_only`.
     - Send messages past `answers_per_day`: Chatter stops replying for that day.
5. **Switch Chatter Off, Remove, and Release Outside Resources**:
   - Click **Switch Chatter Off** and confirm WhatsApp stops answering while voice calls still work.
   - Click **Remove Phone** (and confirm). Your **Report** snapshot remains readable, while your API key and caller numbers are erased from the Service.
   - *Clean-up inside your own accounts*: Since the Service never deletes your Telnyx number or disconnects your WhatsApp Business Account for you, manually disconnect the number in Meta WhatsApp Manager / Telnyx WhatsApp settings and release the Telnyx phone number when finished testing to stop monthly charges.
