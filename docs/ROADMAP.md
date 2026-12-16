# SpendFuse roadmap for businesses

What is built, and what each next step needs. Items marked **needs the
owner** need a decision, an account, money or a lawyer, and are not started
in code on purpose. A half-built payment integration in a public security
repository does more harm than good.

## Built

| Business need | In SpendFuse | Where |
| --- | --- | --- |
| A budget per agent, project or team | Named agent tokens, per-agent per-payment, daily and hourly limits | README, *Teams, rules and finance* |
| Limits per vendor | Per-address or per-host limits with a display name | same |
| Two people above a set amount | `twoApproversAbove`, named approvers | same |
| A person checks every new vendor | `newRecipientApproval` | same |
| Alerts on spending spikes | Daily % and hourly alerts | same |
| Approvals on the phone | Notifications to Slack, Teams or any webhook, with a link to the console (deciding happens in the console, which works in a phone browser) | same |
| Finance-ready records | Task tag, receipts, CSV export (generic, Xero and QuickBooks layouts), monthly report | same |

## Next steps

### 1. Card payments under the same policy: **needs the owner**

Most companies pay with cards, not stablecoins. The plan is a third rail
beside transfers and x402. Nothing is built yet.

- **How it would work:** each agent gets its own virtual card (Stripe
  Issuing). When the card is used, Stripe asks SpendFuse in real time
  (the `issuing_authorization.request` webhook) whether to approve. SpendFuse
  applies the same policy: kill switch, per-agent, vendor (merchant),
  hourly and daily limits. It answers within Stripe's time limit (about 2
  seconds) and records the decision in the same ledger.
- **Approvals:** a card payment cannot wait for a person, because Stripe
  needs the answer at once. Above the approval line, the agent first asks
  for a **pre-approval** (amount, merchant, expiry). A person approves it in
  the console, then the matching card payment goes through automatically.
- **Vendors:** the merchant's name and category from Stripe become the
  vendor, so the existing `vendors` rules and reports apply.
- **What it needs from you:**
  - a Stripe account with Issuing turned on (business verification;
    Stripe charges per card and per transaction; check current pricing
    and country availability);
  - test-mode API keys to build and test against;
  - a public HTTPS address for the guard, so Stripe can reach it.
- **Size:** about one to two weeks of work once the account exists.

### 2. Approve and Deny buttons inside Slack or Teams: **needs the owner**

Today the message links to the console. Buttons inside Slack need:
- a Slack app (or Teams bot) installed in your workspace;
- a public HTTPS address for the guard, so Slack can send the button press;
- a mapping from each Slack user to a named SpendFuse approver.

The guard would check Slack's request signature. It would accept a press
only from a mapped approver, and would still apply two-person approval.

### 3. Company login (SSO): **needs the owner**

Each approver signs in to the console with Google Workspace, Microsoft
Entra or Okta instead of pasting a token. This needs to know which identity
provider you use, and an app registered there. It replaces shared admin
tokens with personal logins that can be turned off when someone leaves.

### 4. Direct Xero or QuickBooks connection: **needs the owner**

The CSV export works today. A direct connection would post each payment as
a bill or bank transaction automatically. It needs a developer app at Xero
or Intuit, and an OAuth sign-in of your company's accounting account.

### 5. Trust before real money: **needs the owner**

- **Independent security audit** of `contracts/src/SpendVault.sol` and the
  guard. This is a paid engagement. The contract is small (about 200
  lines), so a focused audit is a modest cost compared with a full protocol
  audit; get quotes from two or three firms.
- **Hosted version:** a managed SpendFuse with uptime guarantees,
  backups of the ledger and a status page. Hosting costs money, and holding
  customers' operator keys raises the stakes. Keep customers' money in their
  own vault contracts (non-custodial), so SpendFuse never holds their funds.
- **Liability terms:** clear terms on who is responsible when an agent
  overspends within the limits a customer set, and what SpendFuse
  guarantees. This needs a lawyer. Being in the payment path can also bring
  payment-licensing rules, especially in the EU. The non-custodial design
  helps, but a lawyer must confirm it before any hosted or paid offer.

## Recommended order

1. Talk to five to ten likely customers (teams whose agents already buy
   APIs or data). Ask which matters most: cards, Slack buttons, SSO or
   accounting. Build that first.
2. Get the contract audited before anyone puts real money in a vault.
3. Then the hosted version and the terms, with a lawyer.
