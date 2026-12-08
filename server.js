'use strict';

require('dotenv').config();
const express = require('express');
const Stripe = require('stripe');
const fs = require('node:fs/promises');
const path = require('node:path');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const BASE_URL = String(process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const CATALOG_PATH = path.join(__dirname, 'products.json');
const PRIVATE_DIR = path.join(__dirname, 'private_data');
const ORDERS_PATH = path.join(PRIVATE_DIR, 'orders.json');
const stripeSecret = process.env.STRIPE_SECRET_KEY;
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

if (!stripeSecret) {
  console.error('Configurazione mancante: imposta STRIPE_SECRET_KEY nel file .env.');
  process.exit(1);
}

// Stripe SDK moderno: client dedicato, chiave letta solo dall'ambiente server.
const stripe = new Stripe(stripeSecret);
let catalog = [];

async function loadCatalog() {
  const raw = await fs.readFile(CATALOG_PATH, 'utf8');
  catalog = JSON.parse(raw);
  if (!Array.isArray(catalog) || catalog.length === 0) throw new Error('products.json non contiene un catalogo valido.');
}


function euroToCents(value) {
  return Math.round(Number(value) * 100);
}

function getValidatedCart(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
    const error = new Error('Il carrello è vuoto o contiene troppi articoli.');
    error.status = 400;
    throw error;
  }

  const normalized = [];
  const seen = new Set();
  for (const row of items) {
    const id = Number(row && row.id);
    const qty = Number(row && row.qty);
    if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 10 || seen.has(id)) {
      const error = new Error('Il carrello contiene un articolo o una quantità non valida.');
      error.status = 400;
      throw error;
    }
    seen.add(id);
    const product = catalog.find(item => item.id === id);
    if (!product || !Number.isFinite(product.price) || product.price <= 0 || product.status) {
      const error = new Error(`L'articolo ${id} non è disponibile per l'acquisto online. Aggiorna il carrello.`);
      error.status = 400;
      throw error;
    }
    normalized.push({ product, qty, unitAmount: euroToCents(product.price) });
  }
  return normalized;
}

async function savePaidOrder(session, eventType) {
  await fs.mkdir(PRIVATE_DIR, { recursive: true });
  let orders = [];
  try { orders = JSON.parse(await fs.readFile(ORDERS_PATH, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  if (!Array.isArray(orders)) orders = [];

  const address = session.shipping_details && session.shipping_details.address
    ? session.shipping_details.address
    : (session.customer_details && session.customer_details.address) || null;
  const order = {
    checkout_session_id: session.id,
    payment_intent: session.payment_intent || null,
    payment_status: session.payment_status,
    event_type: eventType,
    amount_total: session.amount_total,
    currency: session.currency,
    customer_name: (session.shipping_details && session.shipping_details.name) || (session.customer_details && session.customer_details.name) || null,
    customer_email: (session.customer_details && session.customer_details.email) || session.customer_email || null,
    customer_phone: (session.customer_details && session.customer_details.phone) || null,
    shipping_address: address,
    delivery_mode: session.metadata && session.metadata.delivery_mode,
    gift_wrap: session.metadata && session.metadata.gift_wrap === 'true',
    cart_summary: session.metadata && session.metadata.cart_summary,
    paid_at: new Date().toISOString()
  };

  const index = orders.findIndex(item => item.checkout_session_id === session.id);
  if (index >= 0) orders[index] = { ...orders[index], ...order };
  else orders.push(order);
  const tempPath = `${ORDERS_PATH}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(orders, null, 2), { mode: 0o600 });
  await fs.rename(tempPath, ORDERS_PATH);
  console.log(`Ordine pagato registrato: ${session.id}`);
}

// Il webhook deve ricevere il body grezzo per verificare la firma Stripe.
app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!webhookSecret) return res.status(503).send('Webhook non configurato.');
  const signature = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
  } catch (error) {
    console.warn('Firma webhook non valida:', error.message);
    return res.status(400).send('Firma webhook non valida.');
  }

  try {
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object;
      if (session.payment_status === 'paid') await savePaidOrder(session, event.type);
    } else if (event.type === 'checkout.session.async_payment_failed') {
      console.warn('Pagamento Checkout non riuscito:', event.data.object.id);
    }
    return res.json({ received: true });
  } catch (error) {
    console.error('Errore durante la registrazione ordine:', error.message);
    return res.status(500).send('Errore nella gestione del webhook.');
  }
});

app.use(express.json({ limit: '32kb' }));

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'profumeria-capricci-checkout' }));

app.post('/api/create-checkout-session', async (req, res) => {
  try {
    const cart = getValidatedCart(req.body && req.body.items);
    const deliveryMode = ['home', 'catania', 'neg'].includes(req.body && req.body.deliveryMode)
      ? req.body.deliveryMode : 'home';
    const giftWrap = req.body && req.body.giftWrap === true;
    const subtotal = cart.reduce((sum, row) => sum + row.unitAmount * row.qty, 0);

    const lineItems = cart.map(({ product, qty, unitAmount }) => ({
      quantity: qty,
      price_data: {
        currency: 'eur',
        unit_amount: unitAmount,
        product_data: {
          name: product.name,
          description: product.department ? `${product.department}${product.subCategory ? ` · ${product.subCategory}` : ''}` : 'Profumeria Capricci'
        }
      }
    }));

    let deliveryLabel;
    let deliveryCents = 0;
    if (deliveryMode === 'home') {
      deliveryLabel = 'Corriere Italia';
      deliveryCents = subtotal >= 5900 ? 0 : 490;
    } else if (deliveryMode === 'catania') {
      deliveryLabel = 'Consegna Ramacca & Catania';
      deliveryCents = 350;
    } else {
      deliveryLabel = 'Ritiro gratuito in negozio';
    }

    if (deliveryCents > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: 'eur',
          unit_amount: deliveryCents,
          product_data: { name: deliveryLabel, description: 'Costo di consegna' }
        }
      });
    }

    const cartSummary = cart.map(({ product, qty }) => `${qty}x ${product.name}`).join(' | ').slice(0, 450);
    const sessionParams = {
      ui_mode: 'hosted_page',
      mode: 'payment',
      line_items: lineItems,
      success_url: `${BASE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/cancel.html`,
      billing_address_collection: 'auto',
      phone_number_collection: { enabled: false },
      automatic_tax: { enabled: false },
      allow_promotion_codes: false,
      submit_type: 'auto',
      locale: 'it',
      customer_creation: 'always',
      integration_identifier: 'hosted_web_0001',
      metadata: {
        origin_context: 'web',
        delivery_mode: deliveryMode,
        delivery_label: deliveryLabel,
        gift_wrap: String(giftWrap),
        cart_summary: cartSummary
      }
    };

    // Checkout raccoglie l'indirizzo di spedizione solo per consegne a domicilio.
    if (deliveryMode !== 'neg') {
      sessionParams.shipping_address_collection = { allowed_countries: ['IT'] };
    }

    const session = await stripe.checkout.sessions.create(sessionParams);
    return res.json({ url: session.url });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    console.error('Creazione Checkout fallita:', error.message);
    return res.status(status).json({ error: status === 400 ? error.message : 'Non è stato possibile creare il pagamento. Verifica la configurazione Stripe e riprova.' });
  }
});

app.get('/api/checkout-session', async (req, res) => {
  const sessionId = String(req.query.session_id || '');
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) return res.status(400).json({ error: 'Sessione non valida.' });
  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    return res.json({
      id: session.id,
      payment_status: session.payment_status,
      amount_total: session.amount_total,
      currency: session.currency,
      customer_name: (session.customer_details && session.customer_details.name) || null
    });
  } catch (_error) {
    return res.status(404).json({ error: 'Non trovo questa sessione di pagamento.' });
  }
});

// I dati degli ordini sono privati e non devono essere serviti come file statici.
app.use('/private_data', (_req, res) => res.sendStatus(404));
app.use(express.static(__dirname, { dotfiles: 'ignore', index: 'index.html' }));

loadCatalog().then(() => {
  app.listen(PORT, () => console.log(`Profumeria Capricci online su ${BASE_URL}`));
}).catch(error => {
  console.error('Impossibile caricare products.json:', error.message);
  process.exit(1);
});
