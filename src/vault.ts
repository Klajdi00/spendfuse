// The SpendVault ABI (contracts/src/SpendVault.sol): the functions and
// errors the guard's VaultPayer needs. Kept by hand in step with the
// contract; the Foundry tests are the reference for its behaviour.

export const SPEND_VAULT_ABI = [
  {
    type: "function",
    name: "pay",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "ref", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "ownerPay",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "ref", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "today",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "day", type: "uint256" },
      { name: "spent", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "paused",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "perTransactionMax",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "dailyMax",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "approvalAbove",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "spentToday",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "event",
    name: "Paid",
    inputs: [
      { name: "to", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
      { name: "day", type: "uint256", indexed: true },
      { name: "byOwner", type: "bool", indexed: false },
      { name: "ref", type: "bytes32", indexed: true },
    ],
  },
  { type: "error", name: "NotOwner", inputs: [] },
  { type: "error", name: "NotOperator", inputs: [] },
  { type: "error", name: "ZeroAddress", inputs: [] },
  { type: "error", name: "ZeroAmount", inputs: [] },
  { type: "error", name: "BadPolicy", inputs: [] },
  {
    type: "error",
    name: "BadRecipient",
    inputs: [{ name: "to", type: "address" }],
  },
  { type: "error", name: "VaultPaused", inputs: [] },
  {
    type: "error",
    name: "RecipientDenied",
    inputs: [{ name: "to", type: "address" }],
  },
  {
    type: "error",
    name: "RecipientNotAllowed",
    inputs: [{ name: "to", type: "address" }],
  },
  {
    type: "error",
    name: "OverPerTransactionCap",
    inputs: [
      { name: "amount", type: "uint256" },
      { name: "cap", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "OverDailyCap",
    inputs: [
      { name: "spentToday", type: "uint256" },
      { name: "amount", type: "uint256" },
      { name: "cap", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "ApprovalRequired",
    inputs: [
      { name: "amount", type: "uint256" },
      { name: "approvalAbove", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "TransferFailed",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
  },
] as const;
