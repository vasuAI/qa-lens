/**
 * OpenAPI spec for the built-in demo API at /api/demo.
 * The demo API has two deliberate bugs so the API agent has something to find:
 *  1. POST /v1/orders with an expired coupon returns 500 instead of 422.
 *  2. PATCH /v1/profile accepts a 9-digit phone number.
 */
export const demoSpec = {
  openapi: "3.0.3",
  info: { title: "FoodGo Checkout API (demo)", version: "1.0.0" },
  paths: {
    "/v1/coupons/apply": {
      post: {
        summary: "Apply a coupon to the cart and return the new total",
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ApplyCoupon" },
              examples: {
                valid: { value: { cartId: "c_8812", coupon: "FLAT50" } },
                invalid_coupon: { value: { cartId: "c_8812", coupon: "NOPE" } },
              },
            },
          },
        },
        responses: { "200": { description: "Coupon applied" }, "422": { description: "Invalid or expired coupon" } },
      },
    },
    "/v1/orders": {
      post: {
        summary: "Place an order for the cart",
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PlaceOrder" },
              examples: {
                valid: { value: { cartId: "c_8812", payment: "card" } },
                expired_coupon: { value: { cartId: "c_8812", coupon: "OLD20", payment: "card" } },
                missing_payment: { value: { cartId: "c_8812" } },
              },
            },
          },
        },
        responses: {
          "201": { description: "Order created" },
          "400": { description: "Validation error" },
          "422": { description: "Coupon expired or invalid" },
        },
      },
    },
    "/v1/profile": {
      patch: {
        summary: "Update the customer's phone number",
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ProfileUpdate" },
              examples: {
                valid: { value: { phone: "9876543210" } },
                invalid_short_phone: { value: { phone: "987654321" } },
              },
            },
          },
        },
        responses: { "200": { description: "Profile updated" }, "400": { description: "Phone must be 10 digits" } },
      },
    },
  },
  components: {
    schemas: {
      ApplyCoupon: {
        type: "object",
        required: ["cartId", "coupon"],
        properties: { cartId: { type: "string" }, coupon: { type: "string" } },
      },
      PlaceOrder: {
        type: "object",
        required: ["cartId", "payment"],
        properties: {
          cartId: { type: "string" },
          coupon: { type: "string" },
          payment: { type: "string", enum: ["card", "upi"] },
        },
      },
      ProfileUpdate: {
        type: "object",
        required: ["phone"],
        properties: { phone: { type: "string", pattern: "^[0-9]{10}$" } },
      },
    },
  },
};

export const demoStory = {
  storyKey: "FG-231",
  story:
    "As a customer, I want to apply a coupon and pay by card or UPI so that I can place my order quickly.",
  acceptanceCriteria: [
    "AC1: A valid coupon reduces the total and shows the saving.",
    "AC2: An expired or invalid coupon shows an error and the total stays the same.",
    "AC3: An order cannot be placed without a payment method.",
    "AC4: The phone number on the profile must be exactly 10 digits.",
  ].join("\n"),
  testData: "Valid coupon: FLAT50\nExpired coupon: OLD20\nTest cart: c_8812",
};

/** Demo-only login for the FoodGo demo web app (/api/demo/web). Not a real account anywhere. */
export const DEMO_WEB_ACCOUNT = { email: "demo@foodgo.test", password: "FoodGoDemo2026" };
