# PizzaHub Server

PizzaHub Server is an Express 5 API used by the PizzaHub Next.js client. Authentication is verified locally with Better Auth JWTs using a remote JWKS endpoint; role and account status are loaded from MongoDB for every protected request.

## Features

- Better Auth JWT verification through JWKS
- Customer, vendor, and admin authorization
- Product listing and admin approval workflow
- Customer COD demo orders
- Vendor order management
- Lifetime Vendor Premium Stripe Checkout
- Profile and product image uploads
- ImgBB with MongoDB GridFS fallback
- Centralized errors and request rate limiting

## Requirements

- Node.js 20 or newer
- npm
- MongoDB
- A running PizzaHub client for JWT signing and JWKS
- Stripe account and one-time price (for Premium)

## Setup

```bash
cd "PizzaHub Server"
npm install
```

Create `.env` in this directory:

```dotenv
NODE_ENV=development
PORT=8000

# MongoDB
MONGODB_URI=mongodb://127.0.0.1:27017/PizzaHub
MONGODB_DATABASE=PizzaHub

# Better Auth JWT verification
AUTH_ISSUER=http://localhost:3000
AUTH_AUDIENCE=http://localhost:8000
AUTH_JWKS_URL=http://localhost:3000/api/auth/jwks
AUTH_JWT_ALGORITHM=EdDSA

# Allowed client origins, comma-separated
FRONTEND_URL=http://localhost:3000
PUBLIC_API_URL=http://localhost:8000

# Stripe (Vendor Premium)
STRIPE_SECRET_KEY=
STRIPE_PRICE_ID=

# Optional hosted image storage
IMGBB_API_KEY=
```

Start the API:

```bash
npm run dev
```

The API listens on `http://localhost:8000`. Verify it with:

```bash
curl http://localhost:8000/api/health
```

## Scripts

```bash
npm run dev    # Run with Node watch mode
npm start      # Run normally
npm test       # Run Node test discovery
```

## API Routes

- `GET /api/health` - database health check
- `GET /api/products` - public approved product catalog
- `GET /api/products/:id` - public or owner/admin product details
- `GET|PATCH /api/users/me` - current profile
- `POST /api/orders` - customer order
- `GET|PATCH /api/orders/...` - customer order history and cancellation
- `GET|POST|PATCH|DELETE /api/vendor/...` - vendor products and orders
- `POST /api/stripe/...` - Premium checkout and verification
- `GET|PATCH /api/admin/...` - administrator users, products, orders, and payments
- `POST /api/uploads/...` - profile and product image uploads

Protected routes require `Authorization: Bearer <JWT>`. The server never trusts role or Premium claims from the JWT; it loads the live user document from MongoDB.

## Authorization

- `user`: place and manage own orders
- `vendor`: manage own products and orders; premium required to create products
- `admin`: approve/reject products and inspect marketplace records

## Stripe Premium

Create a Stripe one-time payment Price and set `STRIPE_PRICE_ID`. The Express server creates Checkout Sessions, independently verifies the paid session, and atomically activates lifetime Vendor Premium. It does not use webhooks or mark a session paid based on a successful redirect alone.

For production, set `PUBLIC_API_URL`, `FRONTEND_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_JWKS_URL`, and Stripe variables to deployed HTTPS URLs.

## Deployment

The project includes `vercel.json` for serverless deployment. In serverless mode the application exports the Express app and does not start a persistent listener. MongoDB connection and database health are handled through request-time connection logic.
