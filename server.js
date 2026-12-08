
require('dotenv').config();

const express = require('express');
const path = require('path');
const { MongoClient } = require('mongodb');

const app = express();
const port = Number(process.env.PORT || 3000);

let client;
let db;

app.disable('x-powered-by');

app.use(express.json({ limit: '2mb' }));

// Sécurité HTTP
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Authentification administration
function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_TOKEN;

  if (!expected) {
    return res.status(503).json({
      error: 'ADMIN_TOKEN non configuré.'
    });
  }

  if (req.get('x-admin-token') !== expected) {
    return res.status(401).json({
      error: 'Accès administration refusé.'
    });
  }

  next();
}

// Nettoyage des produits
function cleanProduct(data) {
  const images = Array.isArray(data.images)
    ? data.images.slice(0, 4).filter(
        x => typeof x === 'string' && x.length < 1200000
      )
    : [];

  return {
    name: String(data.name || '').trim().slice(0, 180),
    price: Math.max(0, Number(data.price) || 0),
    oldPrice: data.oldPrice == null
      ? null
      : Math.max(0, Number(data.oldPrice) || 0),
    category: String(data.category || 'Beauté').slice(0, 60),
    sizes: Array.isArray(data.sizes)
      ? data.sizes.slice(0, 30).map(String)
      : [],
    homme: !!data.homme,
    femme: !!data.femme,
    soldOut: !!data.soldOut,
    description: String(data.description || '').slice(0, 4000),
    images,
    supplier: String(data.supplier || '').slice(0, 300),
    batchNumber: String(data.batchNumber || '').slice(0, 100),
    expiryDate: String(data.expiryDate || '').slice(0, 20),
    pao: String(data.pao || '').slice(0, 30),
    createdAt: Number(data.createdAt) || Date.now()
  };
}

// Santé du serveur
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    database: db ? 'connected' : 'offline'
  });
});

// Liste des produits
app.get('/api/products', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');

    const products = await db.collection('products')
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.json(products);
  } catch (e) {
    next(e);
  }
});

// Ajouter ou modifier un produit
app.post('/api/products', requireAdmin, async (req, res, next) => {
  try {
    const p = cleanProduct(req.body);

    if (!p.name) {
      return res.status(400).json({
        error: 'Nom du produit obligatoire.'
      });
    }

    p.id = String(req.body.id || `p${Date.now()}`).slice(0, 100);

    await db.collection('products').updateOne(
      { id: p.id },
      { $set: p },
      { upsert: true }
    );

    res.status(201).json(p);
  } catch (e) {
    next(e);
  }
});

// Supprimer un produit
app.delete('/api/products/:id', requireAdmin, async (req, res, next) => {
  try {
    await db.collection('products').deleteOne({
      id: req.params.id
    });

    res.sendStatus(204);
  } catch (e) {
    next(e);
  }
});

// Enregistrer une commande
app.post('/api/orders', async (req, res, next) => {
  try {
    const { customer = {}, items = [] } = req.body || {};

    const phone = String(customer.phone || '');

    if (
      !/^\d{8}$/.test(phone) ||
      !customer.firstName ||
      !customer.lastName ||
      !customer.governorate ||
      !customer.address ||
      !Array.isArray(items) ||
      !items.length ||
      items.length > 40
    ) {
      return res.status(400).json({
        error: 'Commande invalide.'
      });
    }

    const productIds = [
      ...new Set(items.map(i => String(i.id || '').slice(0, 100)))
    ];

    const products = await db.collection('products')
      .find({ id: { $in: productIds } })
      .toArray();

    const byId = new Map(products.map(p => [p.id, p]));

    if (
      items.some(
        i => !byId.has(String(i.id || '')) ||
        byId.get(String(i.id || '')).soldOut
      )
    ) {
      return res.status(400).json({
        error: 'Un produit n’est plus disponible.'
      });
    }

    const safeItems = items.map(i => {
      const p = byId.get(String(i.id));

      return {
        id: p.id,
        name: p.name,
        qty: Math.max(1, Math.min(30, Number(i.qty) || 1)),
        unitPrice: Number(p.price) || 0,
        size: String(i.size || '').slice(0, 30),
        gender: String(i.gender || '').slice(0, 20)
      };
    });

    const subtotal = safeItems.reduce(
      (sum, i) => sum + i.unitPrice * i.qty,
      0
    );

    const shipping = subtotal === 0 || subtotal >= 129 ? 0 : 8;

    const doc = {
      customer: {
        firstName: String(customer.firstName).trim().slice(0, 100),
        lastName: String(customer.lastName).trim().slice(0, 100),
        phone,
        governorate: String(customer.governorate).slice(0, 100),
        address: String(customer.address).trim().slice(0, 500)
      },
      items: safeItems,
      totals: {
        subtotal,
        shipping,
        total: subtotal + shipping
      },
      status: 'received',
      createdAt: new Date()
    };

    const result = await db.collection('orders').insertOne(doc);

    res.status(201).json({
      id: result.insertedId.toString(),
      saved: true
    });

  } catch (e) {
    next(e);
  }
});

// ======================================
// IMAGES : DOSSIER ASSETS/PRODUCTS
// ======================================

app.use(
  '/assets',
  express.static(path.join(__dirname, 'assets'), {
    maxAge: '1h',
    fallthrough: true
  })
);

// Fichiers du site
app.use(
  express.static(__dirname, {
    extensions: ['html'],
    maxAge: '1h'
  })
);

// Gestion des erreurs
app.use((err, req, res, next) => {
  console.error(err);

  res.status(500).json({
    error: 'Erreur serveur.'
  });
});

// Connexion MongoDB et démarrage
async function start() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI manque dans .env');
  }

  client = new MongoClient(process.env.MONGODB_URI);

  await client.connect();

  db = client.db(process.env.MONGODB_DB || 'deuro');

  await db.collection('products').createIndex(
    { id: 1 },
    { unique: true }
  );

  await db.collection('orders').createIndex({
    createdAt: -1
  });

  // Import initial du catalogue si nécessaire
  if (
    await db.collection('products').estimatedDocumentCount() === 0
  ) {
    const seed = require('./seed-products.json');

    await db.collection('products').insertMany(
      seed.map(p => ({
        ...p,
        images: (p.images || []).slice(0, 4)
      }))
    );

    console.log(`Catalogue initial importé : ${seed.length} produits`);
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Deuro prêt sur le port ${port}`);
    console.log('Images accessibles depuis /assets/');
  });
}

start().catch(e => {
  console.error('Erreur de démarrage :', e);
  process.exit(1);
});
