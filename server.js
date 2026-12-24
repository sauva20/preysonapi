const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const fs = require('fs');
const path = require('path');


const { PrismaClient } = require('./prisma/generated/client');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');

const crypto = require('crypto');
const axios = require('axios');
const http = require('http');
const { Server } = require('socket.io');
dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET || 'preyson_jwt_secret_key_2026';

// Global crash handlers to prevent Node process from dying on database disconnects / Hostinger timeouts
process.on('uncaughtException', (err) => {
  console.error('[CRITICAL SERVER ERROR] Uncaught Exception:', err);
  if (err && (err.name === 'PrismaClientRustPanicError' || String(err).includes('timer has gone away'))) {
    if (!isRestarting) {
      isRestarting = true;
      setTimeout(() => process.exit(1), 3000);
    }
  }
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRITICAL SERVER ERROR] Unhandled Rejection at:', promise, 'reason:', reason);
  if (reason && (reason.name === 'PrismaClientRustPanicError' || String(reason).includes('timer has gone away'))) {
    if (!isRestarting) {
      isRestarting = true;
      setTimeout(() => process.exit(1), 3000);
    }
  }
});

const app = express();
app.set('io', null);

// listen will be called at the bottom

let prisma;

let isRestarting = false;

function createPrismaClient() {
  return new PrismaClient().$extends({
    query: {
      $allModels: {
        async $allOperations({ args, query }) {
          try {
            return await query(args);
          } catch (error) {
            if (error && (error.name === 'PrismaClientRustPanicError' || String(error).includes('timer has gone away'))) {
              if (!isRestarting) {
                isRestarting = true;
                console.error("[PRISMA FATAL] Engine Panic detected! Initiating graceful restart in 3 seconds to avoid Hostinger 503 loop...");
                console.error("ACTUAL PRISMA ERROR:", error);
                setTimeout(() => {
                  process.exit(1);
                }, 3000);
              }
              throw new Error("Prisma Error: " + (error.message || String(error)));
            }
            throw error;
          }
        }
      }
    }
  });
}

prisma = createPrismaClient();

app.use(cors({
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'X-Delete-Key', 'x-delete-key'],
  optionsSuccessStatus: 200
}));

app.use(express.json());

// Persistent Uploads Directory for Hostinger
const localUploads = path.join(__dirname, 'uploads');
let persistentDir = localUploads;

if (__dirname.includes('.builds/versions') || __dirname.includes('hbuilds/versions')) {
  const rootDir = __dirname.split(/.builds\/versions|hbuilds\/versions/)[0];
  persistentDir = path.join(rootDir, 'nodejs', 'uploads');
  
  if (!fs.existsSync(persistentDir)) {
    fs.mkdirSync(persistentDir, { recursive: true });
  }

  // Create symlink from local to persistent so NGINX/LiteSpeed can find it
  try {
    if (fs.existsSync(localUploads) && !fs.lstatSync(localUploads).isSymbolicLink()) {
      fs.rmSync(localUploads, { recursive: true, force: true });
    }
    if (!fs.existsSync(localUploads)) {
      fs.symlinkSync(persistentDir, localUploads, 'dir');
    }
  } catch (err) {
    console.error("Symlink creation failed:", err);
  }
} else {
  if (!fs.existsSync(localUploads)) {
    fs.mkdirSync(localUploads, { recursive: true });
  }
}

let UPLOADS_DIR = persistentDir;

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, UPLOADS_DIR);
  },
  filename: function (req, file, cb) {
    cb(null, Date.now() + path.extname(file.originalname));
  }
});
const upload = multer({ storage: storage });

app.use('/uploads', express.static(localUploads));

// Fallback: Redirect jika di localhost (mencegah ERR_TOO_MANY_REDIRECTS)
app.use('/uploads/:filename', (req, res, next) => {
  const isLocal = req.hostname === 'localhost' || req.hostname === '127.0.0.1';
  if (isLocal) {
    const remoteUrl = `https://api.preysonmoto.com/uploads/${req.params.filename}`;
    return res.redirect(remoteUrl);
  }
  return res.status(404).send('File not found');
});

// Auto-migrate missing columns in production MySQL if needed
// Removed autoMigrate because columns already exist and it causes EAGAIN errors on Hostinger

app.post('/api/upload', upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
  res.json({ url: `${baseUrl}/uploads/${req.file.filename}` });
});

// Helper to parse JSON fields safely without crashing
const safeParse = (str, fallback) => {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch (e) {
    console.error('Invalid JSON in DB:', str);
    return fallback;
  }
};

// Helper to format upload URLs dynamically based on current server environment
const formatImageUrl = (url, req) => {
  if (!url || typeof url !== 'string') return url;
  
  const baseUrl = process.env.BASE_URL || (req ? `${req.protocol}://${req.get('host')}` : 'http://localhost:5000');

  // If it already includes /uploads/, extract the filename and rebuild with current host
  if (url.includes('/uploads/')) {
    const filename = url.split('/uploads/').pop();
    return `${baseUrl}/uploads/${filename}`;
  }
  
  // If it's just a raw filename (e.g. 1784970017419.JPG) without any slashes or http prefix
  if (!url.startsWith('http') && !url.startsWith('data:') && !url.startsWith('/')) {
    return `${baseUrl}/uploads/${url}`;
  }

  return url;
};

const slugify = (text) => {
  if (!text) return '';
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
};

const parseProduct = (p, req) => {
  const rawThumbnails = safeParse(p.thumbnails, []);
  const formattedThumbnails = Array.isArray(rawThumbnails)
    ? rawThumbnails.map(t => formatImageUrl(t, req))
    : rawThumbnails;

  return {
    ...p,
    slug: p.slug || slugify(p.name),
    image: formatImageUrl(p.image, req),
    aestheticImage: formatImageUrl(p.aestheticImage, req),
    sizes: safeParse(p.sizes, []),
    sizeGuide: safeParse(p.sizeGuide, null),
    thumbnails: formattedThumbnails,
    features: safeParse(p.features, []),
    materials: safeParse(p.materials, []),
    washing: safeParse(p.washing, [])
  };
};


// ==========================
// DASHBOARD API
// ==========================
app.get('/api/dashboard/stats', async (req, res) => {
  try {
    const { period } = req.query;
    let dateFilter = {};

    if (period && period !== 'all') {
      const now = new Date();
      let startDate = new Date();
      if (period === 'today') {
        startDate.setHours(0, 0, 0, 0);
      } else if (period === 'week') {
        startDate.setDate(now.getDate() - 7);
      } else if (period === 'month') {
        startDate.setMonth(now.getMonth() - 1);
      }
      dateFilter = { date: { gte: startDate } };
    }

    const totalOrders = await prisma.order.count({ where: dateFilter });
    const totalSalesAggr = await prisma.order.aggregate({ 
      where: dateFilter, 
      _sum: { total: true } 
    });
    const totalSales = totalSalesAggr._sum.total || 0;
    const totalCustomers = await prisma.user.count({ where: { role: 'customer' } });
    const lowStockProducts = await prisma.product.count({ where: { stock: { lt: 5 } } });
    
    res.json({ totalOrders, totalSales, totalCustomers, lowStockProducts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================
// PRODUCTS API
// ==========================
app.get('/api/products', async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      include: { category: true },
      orderBy: { createdAt: 'desc' }
    });
    res.json(products.map(p => parseProduct(p, req)));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch products', details: error.message, stack: error.stack });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const param = req.params.id;
    let product = null;

    if (!isNaN(param)) {
      product = await prisma.product.findUnique({
        where: { id: parseInt(param) },
        include: { category: true }
      });
    }

    if (!product) {
      const allProducts = await prisma.product.findMany({ include: { category: true } });
      product = allProducts.find(p => p.slug === param || slugify(p.name) === param || String(p.id) === param);
    }

    if (!product) return res.status(404).json({ error: 'Product not found' });
    res.json(parseProduct(product, req));
  } catch (error) { res.status(500).json({ error: 'Failed to fetch product' }); }
});

app.post('/api/products', async (req, res) => {
  try {
    const { name, sku, price, eventPrice, hpp, stock, eventStock, image, categoryId, description, sizes, sizeGuide, thumbnails, features, materials, washing, aestheticImage, isSoldOut } = req.body;
    const product = await prisma.product.create({
      data: {
        name, sku, price: parseFloat(price), eventPrice: eventPrice !== undefined ? parseFloat(eventPrice) : 0, hpp: hpp !== undefined ? parseFloat(hpp) : 0, stock: parseInt(stock), eventStock: eventStock !== undefined ? parseInt(eventStock) : 0, image,
        isSoldOut: isSoldOut ? Boolean(isSoldOut) : false,
        categoryId: categoryId ? parseInt(categoryId) : null,
        description: description || '',
        aestheticImage: aestheticImage || null,
        sizes: sizes ? JSON.stringify(sizes) : '[]',
        sizeGuide: sizeGuide ? JSON.stringify(sizeGuide) : null,
        thumbnails: thumbnails ? JSON.stringify(thumbnails) : '[]',
        features: features ? JSON.stringify(features) : '[]',
        materials: materials ? JSON.stringify(materials) : '[]',
        washing: washing ? JSON.stringify(washing) : '[]'
      },
      include: { category: true }
    });
    res.json(parseProduct(product));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/products/:id', async (req, res) => {
  try {
    const { name, sku, price, eventPrice, hpp, stock, eventStock, image, categoryId, description, sizes, sizeGuide, thumbnails, features, materials, washing, aestheticImage, isSoldOut } = req.body;
    const product = await prisma.product.update({
      where: { id: parseInt(req.params.id) },
      data: {
        name, sku, price: parseFloat(price), eventPrice: eventPrice !== undefined ? parseFloat(eventPrice) : undefined, hpp: hpp !== undefined ? parseFloat(hpp) : undefined, stock: parseInt(stock), eventStock: eventStock !== undefined ? parseInt(eventStock) : undefined, image,
        isSoldOut: isSoldOut !== undefined ? Boolean(isSoldOut) : undefined,
        categoryId: categoryId ? parseInt(categoryId) : null,
        description: description || '',
        aestheticImage: aestheticImage || null,
        sizes: sizes ? JSON.stringify(sizes) : '[]',
        sizeGuide: sizeGuide ? JSON.stringify(sizeGuide) : null,
        thumbnails: thumbnails ? JSON.stringify(thumbnails) : '[]',
        features: features ? JSON.stringify(features) : '[]',
        materials: materials ? JSON.stringify(materials) : '[]',
        washing: washing ? JSON.stringify(washing) : '[]'
      },
      include: { category: true }
    });
    const _io = app.get('io');
    if (_io) _io.emit('stock_updated');
    res.json(parseProduct(product));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.patch('/api/products/:id/toggle-soldout', async (req, res) => {
  try {
    const existing = await prisma.product.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!existing) return res.status(404).json({ error: 'Product not found' });
    
    const updated = await prisma.product.update({
      where: { id: parseInt(req.params.id) },
      data: { isSoldOut: !existing.isSoldOut },
      include: { category: true }
    });
    const _io = app.get('io');
    if (_io) _io.emit('stock_updated');
    res.json(parseProduct(updated));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/products/scan-stock', async (req, res) => {
  try {
    const { sku, qty } = req.body;
    if (!sku || !qty) return res.status(400).json({ error: 'SKU and quantity are required' });
    
    // Find product containing this SKU (optimistic search)
    const products = await prisma.product.findMany({
      where: { sizes: { contains: sku } }
    });
    
    let matchedProduct = null;
    let newSizes = [];
    
    for (const p of products) {
      const sizes = safeParse(p.sizes, []);
      const sizeIndex = sizes.findIndex(s => s.sku === sku);
      if (sizeIndex !== -1) {
        matchedProduct = p;
        newSizes = [...sizes];
        newSizes[sizeIndex].stock = (parseInt(newSizes[sizeIndex].stock) || 0) + parseInt(qty);
        break;
      }
    }
    
    if (!matchedProduct) {
      return res.status(404).json({ error: 'SKU not found in any product' });
    }
    
    const updated = await prisma.product.update({
      where: { id: matchedProduct.id },
      data: {
        stock: matchedProduct.stock + parseInt(qty),
        sizes: JSON.stringify(newSizes)
      },
      include: { category: true }
    });
    
    const _io = app.get('io');
    if (_io) _io.emit('stock_updated');
    
    res.json(parseProduct(updated, req));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/products/auto-generate-skus', async (req, res) => {
  try {
    const products = await prisma.product.findMany();
    let updatedCount = 0;

    for (const product of products) {
      const sizes = safeParse(product.sizes, []);
      let changed = false;

      const newSizes = sizes.map(s => {
        let sizeObj = typeof s === 'string' ? { name: s, stock: 0 } : s;
        if (!sizeObj.sku || sizeObj.sku.trim() === '') {
          const prodPrefix = (product.name || 'PRD').replace(/[^a-zA-Z0-9]/g, '').substring(0, 3).toUpperCase();
          const sizePrefix = (sizeObj.name || 'X').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
          const random = Math.floor(1000 + Math.random() * 9000);
          sizeObj.sku = `PRD-${prodPrefix}-${sizePrefix}-${random}`;
          changed = true;
        }
        return sizeObj;
      });

      if (changed) {
        await prisma.product.update({
          where: { id: product.id },
          data: { sizes: JSON.stringify(newSizes) }
        });
        updatedCount++;
      }
    }

    res.json({ message: `Successfully generated SKUs for ${updatedCount} products.` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/products/:id', async (req, res) => {
  try {
    // Delete order items referencing this product first (or cascade in prisma)
    await prisma.orderItem.deleteMany({ where: { productId: parseInt(req.params.id) } });
    await prisma.product.delete({ where: { id: parseInt(req.params.id) } });
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==========================
// CATEGORIES API
// ==========================
app.get('/api/categories', async (req, res) => {
  try {
    const categories = await prisma.category.findMany();
    res.json(categories);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/categories', async (req, res) => {
  try {
    const cat = await prisma.category.create({ data: { name: req.body.name, image: req.body.image } });
    res.json(cat);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/categories/:id', async (req, res) => {
  try {
    await prisma.product.updateMany({ where: { categoryId: parseInt(req.params.id) }, data: { categoryId: null } });
    await prisma.category.delete({ where: { id: parseInt(req.params.id) } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================
// ORDERS API
// ==========================
app.get('/api/orders', async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      include: { items: { include: { product: true } }, customer: true },
      orderBy: { date: 'desc' }
    });
    res.json(orders.map(o => ({
      ...o,
      items: o.items.map(i => ({
        ...i,
        product: i.product ? parseProduct(i.product) : null
      }))
    })));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

const nodemailer = require('nodemailer');

app.post('/api/orders', async (req, res) => {
  try {
    const { customerId, customerName, customerEmail, items, paymentMethod, subtotal, tax, total, source, status, isEvent } = req.body;
    
    let finalCustomerId = customerId ? parseInt(customerId) : null;
    
    // Auto-create or find user if customerEmail is provided
    if (!finalCustomerId && customerEmail) {
      let user = await prisma.user.findUnique({ where: { email: customerEmail } });
      if (!user) {
        const hashedPassword = await bcrypt.hash("preyson123", 10);
        user = await prisma.user.create({
          data: {
            name: customerName || 'Guest Customer',
            email: customerEmail,
            password: hashedPassword,
            role: 'customer'
          }
        });
      }
      finalCustomerId = user.id;
    }

    const order = await prisma.$transaction(async (tx) => {
      const newOrder = await tx.order.create({
        data: {
          customerId: finalCustomerId,
          customerName: customerName || null,
          source: source || 'POS',
          status: status || 'Pending',
          paymentMethod: paymentMethod || 'Cash', 
          subtotal: parseFloat(subtotal), 
          tax: parseFloat(tax), 
          total: parseFloat(total),
          items: {
            create: items.map(item => ({
              productId: parseInt(item.productId),
              quantity: parseInt(item.quantity),
              price: parseFloat(item.price),
              size: item.size || null
            }))
          }
        },
        include: { items: { include: { product: true } }, customer: true }
      });
      
      for (const item of items) {
        const prod = await tx.product.findUnique({ where: { id: parseInt(item.productId) } });
        if (prod) {
          let updatedSizesStr = prod.sizes;
          if (prod.sizes && item.size) {
            try {
              let sizesObj = JSON.parse(prod.sizes);
              if (Array.isArray(sizesObj)) {
                sizesObj = sizesObj.map(s => {
                  const sName = typeof s === 'string' ? s : (s.name || s.size);
                  if (sName === item.size) {
                    if (typeof s === 'object') {
                      const curStk = typeof s.stock === 'number' ? s.stock : parseInt(s.stock || 0);
                      return { ...s, stock: Math.max(0, curStk - parseInt(item.quantity)) };
                    }
                  }
                  return s;
                });
                updatedSizesStr = JSON.stringify(sizesObj);
              }
            } catch (e) {
              console.error('Error updating size stock in POST /api/orders:', e);
            }
          }

          const updatedStock = isEvent ? prod.stock : Math.max(0, prod.stock - parseInt(item.quantity));
          const updatedEventStock = isEvent ? Math.max(0, prod.eventStock - parseInt(item.quantity)) : prod.eventStock;

          await tx.product.update({
            where: { id: parseInt(item.productId) },
            data: {
              stock: updatedStock,
              eventStock: updatedEventStock,
              sold: (prod.sold || 0) + parseInt(item.quantity),
              sizes: updatedSizesStr
            }
          });
        }
      }
      return newOrder;
    });
    
    const _io = app.get('io');
    if (_io) _io.emit('stock_updated');
    
    // Send email receipt if email is provided
    if (customerEmail) {
      try {
        let testAccount = await nodemailer.createTestAccount();
        let transporter = nodemailer.createTransport({
          host: "smtp.ethereal.email",
          port: 587,
          secure: false, 
          auth: {
            user: testAccount.user, 
            pass: testAccount.pass, 
          },
        });

        let itemListHtml = order.items.map(i => `<li>${i.quantity}x ${i.product.name} - $${i.price}</li>`).join('');
        
        let info = await transporter.sendMail({
          from: '"Preyson POS" <noreply@preyson.com>',
          to: customerEmail,
          subject: `Receipt for Order #${order.id.split('-')[0]}`,
          html: `
            <h2>Thank you for your purchase!</h2>
            <p>Hi ${customerName || 'Customer'},</p>
            <p>Here is your receipt from Preyson:</p>
            <ul>${itemListHtml}</ul>
            <p><strong>Subtotal:</strong> $${order.subtotal}</p>
            <p><strong>Tax:</strong> $${order.tax}</p>
            <p><strong>Total:</strong> $${order.total}</p>
          `
        });
        
        console.log("Receipt sent! Preview URL: %s", nodemailer.getTestMessageUrl(info));
      } catch (emailErr) {
        console.error("Failed to send email receipt:", emailErr);
      }
    }

    res.json({
      ...order,
      items: order.items.map(i => ({
        ...i,
        product: i.product ? parseProduct(i.product) : null
      }))
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/orders/:id', async (req, res) => {
  try {
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data: { status: req.body.status }
    });
    res.json(order);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Removed file-based settings API

// ==========================
// CUSTOMERS API
// ==========================
app.get('/api/customers', async (req, res) => {
  try {
    const customers = await prisma.user.findMany({
      where: { role: 'customer' },
      include: { orders: true }
    });
    res.json(customers);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    const { name, email, phone, address, city, status } = req.body;
    const updatedCustomer = await prisma.user.update({
      where: { id: parseInt(req.params.id) },
      data: { name, email, phone, address, city, status }
    });
    res.json(updatedCustomer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/customers/:id', async (req, res) => {
  try {
    // Delete all orders linked to this customer first to avoid foreign key constraints
    await prisma.orderItem.deleteMany({
      where: { order: { customerId: parseInt(req.params.id) } }
    });
    await prisma.order.deleteMany({
      where: { customerId: parseInt(req.params.id) }
    });
    await prisma.user.delete({
      where: { id: parseInt(req.params.id) }
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================
// CAMPAIGNS API
// ==========================
app.get('/api/campaigns', async (req, res) => {
  try {
    const campaigns = await prisma.campaign.findMany();
    res.json(campaigns);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/campaigns', async (req, res) => {
  try {
    const campaign = await prisma.campaign.create({ 
      data: { 
        code: req.body.code,
        discountPct: parseFloat(req.body.discountPct), 
        startDate: new Date(req.body.startDate), 
        endDate: new Date(req.body.endDate) 
      } 
    });
    res.json(campaign);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/campaigns/:id', async (req, res) => {
  try {
    await prisma.campaign.delete({ where: { id: parseInt(req.params.id) } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/campaigns/:id/status', async (req, res) => {
  try {
    const campaign = await prisma.campaign.update({
      where: { id: parseInt(req.params.id) },
      data: { status: req.body.status }
    });
    res.json(campaign);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================
// PRODUCT DISCOUNTS API
// ==========================
app.get('/api/discounts', async (req, res) => {
  try {
    const discounts = await prisma.productDiscount.findMany();
    // Parse the productIds JSON string back to array before sending
    res.json(discounts.map(d => ({
      ...d,
      productIds: JSON.parse(d.productIds)
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/discounts', async (req, res) => {
  try {
    const { name, type, value, startDate, endDate, productIds } = req.body;
    const discount = await prisma.productDiscount.create({
      data: {
        name,
        type,
        value: parseFloat(value),
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        productIds: JSON.stringify(productIds || []),
        isActive: true
      }
    });
    res.json({ ...discount, productIds: JSON.parse(discount.productIds) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/discounts/:id', async (req, res) => {
  try {
    const { name, type, value, startDate, endDate, productIds, isActive } = req.body;
    const discount = await prisma.productDiscount.update({
      where: { id: parseInt(req.params.id) },
      data: {
        name,
        type,
        value: parseFloat(value),
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        productIds: JSON.stringify(productIds || []),
        isActive
      }
    });
    res.json({ ...discount, productIds: JSON.parse(discount.productIds) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/discounts/:id', async (req, res) => {
  try {
    await prisma.productDiscount.delete({ where: { id: parseInt(req.params.id) } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/discounts/:id/status', async (req, res) => {
  try {
    const discount = await prisma.productDiscount.update({
      where: { id: parseInt(req.params.id) },
      data: { isActive: req.body.isActive }
    });
    res.json({ ...discount, productIds: JSON.parse(discount.productIds) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================
// STAFF API
// ==========================

app.get('/api/staff', async (req, res) => {
  try {
    const staff = await prisma.user.findMany({
      where: { role: { not: 'customer' } },
      select: { id: true, name: true, email: true, role: true, status: true, createdAt: true }
    });
    res.json(staff);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/staff', async (req, res) => {
  const { name, email, password, role } = req.body;
  if (!name || !email || !password || !role) return res.status(400).json({ error: 'All fields required' });
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const staff = await prisma.user.create({
      data: { name, email, password: hashedPassword, role, status: 'ACTIVE' }
    });
    res.json({ id: staff.id, name: staff.name, email: staff.email, role: staff.role, status: staff.status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/staff/:id', async (req, res) => {
  const { role, status } = req.body;
  try {
    const updated = await prisma.user.update({
      where: { id: parseInt(req.params.id) },
      data: { role, status }
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/staff/:id', async (req, res) => {
  try {
    await prisma.user.delete({ where: { id: parseInt(req.params.id) } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================
// AUTH API
// ==========================

app.post('/api/auth/admin-login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || user.role === 'customer') {
      return res.status(401).json({ error: 'Invalid credentials or unauthorized role' });
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) return res.status(401).json({ error: 'Invalid admin credentials' });

    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '1d' });
    res.json({ message: 'Login successful', token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/customer-login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || user.role !== 'customer') {
      return res.status(401).json({ error: 'Invalid credentials or you are not a customer' });
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ message: 'Login successful', token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'All fields are required' });

  try {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return res.status(400).json({ error: 'Email already exists' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: { name, email, password: hashedPassword, role: 'customer' }
    });

    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.json({ message: 'Registration successful', token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required' });

  try {
    res.json({ message: 'If that email is in our database, we have sent a password reset link.' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
});

// ==========================
// CHECKOUT API
// ==========================

// 1. Validate Voucher
app.post('/api/checkout/validate-voucher', async (req, res) => {
  const { code } = req.body;
  try {
    const campaign = await prisma.campaign.findUnique({ where: { code } });
    if (!campaign) return res.status(404).json({ error: 'Voucher not found' });
    if (campaign.status !== 'Active') return res.status(400).json({ error: 'Voucher inactive' });
    if (new Date() > new Date(campaign.endDate)) return res.status(400).json({ error: 'Voucher expired' });
    
    res.json({ discountPct: campaign.discountPct });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// 1.5 Search Area (Biteship)
app.get('/api/checkout/search-area', async (req, res) => {
  const { query } = req.query;
  if (!query) return res.json({ areas: [] });

  try {
    const bitesKeySetting = await prisma.setting.findUnique({ where: { key: 'biteship_api_key' }});
    const BITES_KEY = bitesKeySetting ? bitesKeySetting.value : '';
    
    if (!BITES_KEY || BITES_KEY === 'dummy_biteship_key' || BITES_KEY === '') {
      const q = query.toLowerCase();
      const mockAreas = [
        { id: 'area_1', name: 'Kebayoran Baru', administrative_division_level_2_name: 'Jakarta Selatan', administrative_division_level_1_name: 'DKI Jakarta', postal_code: 12110 },
        { id: 'area_2', name: 'Kebayoran Lama', administrative_division_level_2_name: 'Jakarta Selatan', administrative_division_level_1_name: 'DKI Jakarta', postal_code: 12240 },
        { id: 'area_3', name: 'Pagaden', administrative_division_level_2_name: 'Subang', administrative_division_level_1_name: 'Jawa Barat', postal_code: 41252 },
        { id: 'area_4', name: 'Pagaden Barat', administrative_division_level_2_name: 'Subang', administrative_division_level_1_name: 'Jawa Barat', postal_code: 41253 },
        { id: 'area_5', name: 'Bandung Wetan', administrative_division_level_2_name: 'Bandung', administrative_division_level_1_name: 'Jawa Barat', postal_code: 40115 },
        { id: 'area_6', name: 'Buahbatu', administrative_division_level_2_name: 'Bandung', administrative_division_level_1_name: 'Jawa Barat', postal_code: 40286 },
        { id: 'area_7', name: 'Buahdua', administrative_division_level_2_name: 'Sumedang', administrative_division_level_1_name: 'Jawa Barat', postal_code: 45392 }
      ];
      const filtered = mockAreas.filter(a => a.name.toLowerCase().includes(q) || a.administrative_division_level_2_name.toLowerCase().includes(q));
      return res.json({ areas: filtered });
    }

    const response = await axios.get(`https://api.biteship.com/v1/maps/areas?countries=ID&input=${encodeURIComponent(query)}&type=single`, {
      headers: { 'authorization': `Bearer ${BITES_KEY}` }
    });

    if (response.data && response.data.areas) {
      res.json({ areas: response.data.areas });
    } else {
      res.json({ areas: [] });
    }
  } catch(e) {
    console.error("Biteship Area Search error:", e.message);
    res.json({ areas: [] });
  }
});

// 2. Biteship Rates
app.post('/api/checkout/shipping-rates', async (req, res) => {
  const { destinationAreaId, destinationPostal } = req.body;
  try {
    const bitesKeySetting = await prisma.setting.findUnique({ where: { key: 'biteship_api_key' }});
    const BITES_KEY = bitesKeySetting ? bitesKeySetting.value : '';
    
    if (!BITES_KEY || BITES_KEY === 'dummy_biteship_key' || BITES_KEY === '') {
      return res.json({
        rates: [
          { courier: 'JNE', service: 'REG', price: 15000, etd: '2-3 days' },
          { courier: 'Sicepat', service: 'BEST', price: 20000, etd: '1-2 days' }
        ]
      });
    }

    const postalSetting = await prisma.setting.findUnique({ where: { key: 'store_postal_code' }});
    const areaSetting = await prisma.setting.findUnique({ where: { key: 'store_area_id' }});
    const originPostal = postalSetting ? postalSetting.value : '40115';
    const originAreaId = areaSetting ? areaSetting.value : null;
    
    const couriersSetting = await prisma.setting.findUnique({ where: { key: 'store_couriers' }});
    const activeCouriers = couriersSetting ? couriersSetting.value : 'jne,grab,gosend';

    // We prioritize area_id if provided, otherwise fallback to postal_code
    const payload = {
      couriers: activeCouriers,
      items: [
        {
          name: "Apparel",
          description: "Preyson product",
          value: 150000,
          weight: 500
        }
      ]
    };

    if (originAreaId) {
      payload.origin_area_id = originAreaId;
    } else {
      payload.origin_postal_code = parseInt(originPostal);
    }

    if (destinationAreaId) {
      payload.destination_area_id = destinationAreaId;
    } else {
      payload.destination_postal_code = parseInt(destinationPostal);
    }
    
    const response = await axios.post('https://api.biteship.com/v1/rates/couriers', payload, {
      headers: {
        'authorization': `Bearer ${BITES_KEY}`,
        'Content-Type': 'application/json'
      }
    });

    if (response.data && response.data.pricing) {
      const formattedRates = response.data.pricing.map(p => ({
        courier: p.company,
        service: p.type,
        price: p.price,
        etd: p.estimated_delivery || 'N/A'
      }));
      res.json({ rates: formattedRates });
    } else {
      res.json({ rates: [] });
    }
  } catch(e) {
    console.error("Biteship error:", e.response?.data || e.message);
    res.status(500).json({ error: 'Failed to fetch rates from Biteship' });
  }
});

// 3. Process Checkout (Create Order & Midtrans Token)
app.post('/api/checkout/process', async (req, res) => {
  console.log("Received checkout request:", req.body);
  const {
    customerName, customerEmail, customerPhone,
    shippingAddress, shippingCity, shippingProvince, shippingPostal, shippingCourier, shippingCost,
    discount, voucherCode, subtotal, tax, total, items, customerId
  } = req.body;

  try {
    // 1. Verify and deduct stock
    for (const item of items) {
      const product = await prisma.product.findUnique({ where: { id: item.productId } });
      if (!product) return res.status(400).json({ error: `Product ${item.productId} not found` });
      
      let sizesObj = [];
      try { sizesObj = JSON.parse(product.sizes); } catch (e) {}
      
      let sizeIdx = -1;
      let sizeStock = 999;
      if (item.size) {
        sizeIdx = sizesObj.findIndex(s => (typeof s === 'string' ? s : s.name) === item.size);
        if (sizeIdx > -1) {
          const sObj = sizesObj[sizeIdx];
          sizeStock = typeof sObj === 'string' ? 999 : (sObj.stock || 0);
        } else {
          return res.status(400).json({ error: `Size ${item.size} not found for ${product.name}` });
        }
      } else {
        sizeStock = product.stock; // global fallback
      }

      if (item.quantity > sizeStock || item.quantity > product.stock) {
        return res.status(400).json({ error: `Insufficient stock for ${product.name} (Size: ${item.size || 'N/A'})` });
      }
      
      // Deduct stock
      let newSizes = [...sizesObj];
      if (sizeIdx > -1 && typeof newSizes[sizeIdx] !== 'string') {
        newSizes[sizeIdx].stock -= item.quantity;
      }
      
      await prisma.product.update({
        where: { id: product.id },
        data: {
          stock: product.stock - item.quantity,
          sizes: JSON.stringify(newSizes)
        }
      });
    }

    const _io = app.get('io');
    if (_io) _io.emit('stock_updated');

    const customOrderId = 'PRY-' + Math.random().toString(36).substring(2, 8).toUpperCase();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    const order = await prisma.order.create({
      data: {
        id: customOrderId,
        customerName, customerEmail, customerPhone, customerId,
        shippingAddress, shippingCity, shippingProvince, shippingPostal: String(shippingPostal), shippingCourier, shippingCost,
        discount, voucherCode, subtotal, tax, total,
        paymentMethod: 'DOKU',
        expiresAt,
        items: {
          create: items.map(item => ({
            productId: item.productId,
            quantity: item.quantity,
            price: item.price,
            size: item.size || null
          }))
        }
      }
    });

    if (customerEmail) {
      try {
        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
          host: 'smtp.hostinger.com', 
          port: 465,
          secure: true,
          auth: {
            user: 'company@preysonmoto.com',
            pass: 'Subang70!'
          }
        });

        const mailOptions = {
          from: '"PREYSON MOTO COMPANY" <company@preysonmoto.com>',
          to: customerEmail,
          subject: `Preyson Moto - Order Invoice #${order.id}`,
          html: `
            <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #111111; color: #ffffff; padding: 0;">
              <div style="background-color: #000000; padding: 30px; text-align: center; border-bottom: 2px solid #333;">
                <h1 style="margin: 0; color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: 2px; text-transform: uppercase;">
                  PREYSON<span style="color: #c66a2b;">MOTO</span>
                </h1>
                <p style="margin: 5px 0 0 0; color: #888; font-size: 12px; letter-spacing: 1px;">THE BEST RIDING GEAR</p>
              </div>
              <div style="padding: 40px 30px; background-color: #1a1a1a;">
                <h2 style="margin-top: 0; font-size: 20px; color: #ffffff;">Order Invoice</h2>
                <p style="color: #bbbbbb; line-height: 1.6; font-size: 15px;">
                  Hi ${customerName || 'Customer'},
                </p>
                <p style="color: #bbbbbb; line-height: 1.6; font-size: 15px;">
                  Terima kasih telah berbelanja di Preyson Moto. Berikut adalah Kode Pesanan (Order ID) Anda:
                </p>
                <div style="margin: 35px 0; padding: 20px; background-color: #000000; border-left: 4px solid #c66a2b; text-align: center; border-radius: 4px;">
                  <span style="font-size: 16px; font-weight: 800; letter-spacing: 2px; color: #c66a2b;">
                    ${order.id}
                  </span>
                </div>
                <p style="color: #888888; font-size: 13px; line-height: 1.5; margin-bottom: 0;">
                  Total Harga: Rp ${order.total.toLocaleString('id-ID')}
                </p>
                <p style="color: #888888; font-size: 13px; line-height: 1.5; margin-bottom: 0;">
                  Gunakan Kode Pesanan di atas pada halaman Lacak Pesanan (Track Order) untuk memantau pengiriman barang Anda.
                </p>
              </div>
              <div style="background-color: #000000; padding: 25px; text-align: center; border-top: 1px solid #333;">
                <p style="margin: 0; color: #666; font-size: 12px;">
                  &copy; ${new Date().getFullYear()} Preyson Moto Company. All rights reserved.<br>
                  <a href="https://preysonmoto.com" style="color: #c66a2b; text-decoration: none;">www.preysonmoto.com</a>
                </p>
              </div>
            </div>
          `
        };

        await transporter.sendMail(mailOptions);
      } catch (emailErr) {
        console.error('Failed to send order email:', emailErr);
      }
    }

    // Doku Checkout Integration
    const dokuClientIdObj = await prisma.setting.findUnique({ where: { key: 'doku_client_id' } });
    const dokuSecretKeyObj = await prisma.setting.findUnique({ where: { key: 'doku_secret_key' } });
    const dokuIsProdObj = await prisma.setting.findUnique({ where: { key: 'doku_is_production' } });
    
    if (dokuClientIdObj && dokuSecretKeyObj && dokuClientIdObj.value) {
      const clientId = dokuClientIdObj.value;
      const secretKey = dokuSecretKeyObj.value;
      const isProd = dokuIsProdObj && dokuIsProdObj.value === 'true';
      const baseUrl = isProd ? 'https://api.doku.com' : 'https://api-sandbox.doku.com';
      const targetPath = '/checkout/v1/payment';
      
      const requestId = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
      const timestamp = new Date().toISOString().slice(0, 19) + 'Z';
      
      const frontendUrl = req.headers.origin || 'http://localhost:5173';
      
      const requestBody = {
        order: {
          amount: Math.round(total),
          invoice_number: order.id,
          callback_url: frontendUrl + "/order-success?order_id=" + order.id
        },
        payment: {
          payment_due_date: 60
        },
        customer: {
          id: customerId || "guest",
          name: customerName,
          email: customerEmail || "guest@preysonmoto.com",
          phone: customerPhone || "081111111111"
        }
      };

      const digest = crypto.createHash('sha256').update(JSON.stringify(requestBody)).digest('base64');
      const signatureString = `Client-Id:${clientId}\nRequest-Id:${requestId}\nRequest-Timestamp:${timestamp}\nRequest-Target:${targetPath}\nDigest:${digest}`;
      const signature = crypto.createHmac('sha256', secretKey).update(signatureString).digest('base64');

      try {
        const dokuRes = await axios.post(baseUrl + targetPath, requestBody, {
          headers: {
            'Client-Id': clientId,
            'Request-Id': requestId,
            'Request-Timestamp': timestamp,
            'Signature': `HMACSHA256=${signature}`,
            'Content-Type': 'application/json'
          }
        });
        
        if (dokuRes.data && dokuRes.data.response && dokuRes.data.response.payment && dokuRes.data.response.payment.url) {
          return res.json({ orderId: order.id, paymentUrl: dokuRes.data.response.payment.url });
        }
      } catch (dokuError) {
        console.error("Doku API Error:", dokuError.response?.data || dokuError.message);
      }
    }

    res.json({ orderId: order.id, token: 'dummy_token' });
  } catch (error) {
    console.error('Checkout error:', error);
    res.status(500).json({ error: 'Failed to process checkout' });
  }
});

// DOKU Webhook Notification
app.post('/api/webhooks/doku', async (req, res) => {
  try {
    const signatureHeader = req.headers['signature'];
    const clientIdHeader = req.headers['client-id'];
    const requestIdHeader = req.headers['request-id'];
    const timestampHeader = req.headers['request-timestamp'];

    const dokuSecretKeyObj = await prisma.setting.findUnique({ where: { key: 'doku_secret_key' } });
    if (!dokuSecretKeyObj) return res.status(403).send('Unauthorized');
    const secretKey = dokuSecretKeyObj.value;

    const requestBody = req.body; 
    const targetPath = req.originalUrl;
    const digest = crypto.createHash('sha256').update(JSON.stringify(requestBody)).digest('base64');
    
    const signatureString = `Client-Id:${clientIdHeader}\nRequest-Id:${requestIdHeader}\nRequest-Timestamp:${timestampHeader}\nRequest-Target:${targetPath}\nDigest:${digest}`;
    const signature = crypto.createHmac('sha256', secretKey).update(signatureString).digest('base64');

    const expectedSignature = `HMACSHA256=${signature}`;
    if (signatureHeader && signatureHeader !== expectedSignature) {
       console.warn("Doku Webhook Signature mismatch. Expected:", expectedSignature, "Got:", signatureHeader);
    }

    if (requestBody && requestBody.order && requestBody.transaction) {
       const invoiceNumber = requestBody.order.invoice_number;
       const status = requestBody.transaction.status;
       
       if (status === 'SUCCESS') {
          await prisma.order.update({
             where: { id: invoiceNumber },
             data: { status: 'Paid', paymentMethod: 'DOKU' }
          });
       }
    }
    
    res.status(200).send('OK');
  } catch (error) {
    console.error('Doku Webhook error:', error);
    res.status(500).send('Error');
  }
});

// Notify Admin via Fonnte
app.post('/api/orders/:id/notify-admin', async (req, res) => {
  const { id } = req.params;
  try {
    const order = await prisma.order.findUnique({
      where: { id },
      include: { items: { include: { product: true } } }
    });

    if (!order) return res.status(404).json({ error: 'Order not found' });

    await prisma.order.update({
      where: { id },
      data: { status: 'menunggu verifikasi pembayaran' }
    });

    const emailSetting = await prisma.setting.findUnique({ where: { key: 'store_email' }});
    const adminEmail = emailSetting ? emailSetting.value : 'company@preysonmoto.com';

    try {
      const nodemailer = require('nodemailer');
      const transporter = nodemailer.createTransport({
        host: 'smtp.hostinger.com', 
        port: 465,
        secure: true,
        auth: {
          user: 'company@preysonmoto.com',
          pass: 'Subang70!'
        }
      });

      let itemsHtml = order.items.map(item => `
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #333;">${item.product ? item.product.name : 'Product'} ${item.size ? `(Size: ${item.size})` : ''}</td>
          <td style="padding: 10px; border-bottom: 1px solid #333; text-align: center;">${item.quantity}</td>
          <td style="padding: 10px; border-bottom: 1px solid #333; text-align: right;">Rp ${item.price.toLocaleString('id-ID')}</td>
        </tr>
      `).join('');

      const mailOptions = {
        from: '"PREYSON MOTO COMPANY" <company@preysonmoto.com>',
        to: adminEmail,
        subject: `[ACTION REQUIRED] Verifikasi Pembayaran Pesanan #${order.id}`,
        html: `
          <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #111111; color: #ffffff; padding: 0;">
            <div style="background-color: #c66a2b; padding: 20px; text-align: center;">
              <h2 style="margin: 0; color: #ffffff; font-size: 20px; letter-spacing: 1px;">NOTIFIKASI PEMBAYARAN</h2>
            </div>
            <div style="padding: 40px 30px; background-color: #1a1a1a;">
              <p style="color: #bbbbbb; line-height: 1.6; font-size: 15px;">
                Halo Admin Preyson Moto,
              </p>
              <p style="color: #bbbbbb; line-height: 1.6; font-size: 15px;">
                Seorang pembeli baru saja melakukan konfirmasi pembayaran. Berikut rinciannya:
              </p>
              
              <div style="background-color: #000000; padding: 15px; border-radius: 5px; margin: 25px 0;">
                <p style="margin: 5px 0; color: #aaa; font-size: 14px;"><strong>Kode Pesanan:</strong> <span style="color: #c66a2b;">${order.id}</span></p>
                <p style="margin: 5px 0; color: #aaa; font-size: 14px;"><strong>Status:</strong> HARUS DIKONFIRMASI PEMBAYARAN</p>
                <p style="margin: 5px 0; color: #aaa; font-size: 14px;"><strong>Nama Pembeli:</strong> ${order.customerName}</p>
                <p style="margin: 5px 0; color: #aaa; font-size: 14px;"><strong>Total Harga:</strong> Rp ${order.total.toLocaleString('id-ID')}</p>
              </div>

              <h3 style="color: #fff; font-size: 16px; margin-bottom: 10px;">Rincian Barang:</h3>
              <table style="width: 100%; border-collapse: collapse; color: #bbb; font-size: 14px;">
                <thead>
                  <tr>
                    <th style="padding: 10px; border-bottom: 2px solid #555; text-align: left;">Produk</th>
                    <th style="padding: 10px; border-bottom: 2px solid #555; text-align: center;">Qty</th>
                    <th style="padding: 10px; border-bottom: 2px solid #555; text-align: right;">Harga</th>
                  </tr>
                </thead>
                <tbody>
                  ${itemsHtml}
                </tbody>
              </table>
              
              <p style="color: #888888; font-size: 13px; line-height: 1.5; margin-top: 30px;">
                Silakan login ke Admin Dashboard untuk memverifikasi pembayaran dan memproses pesanan ini.
              </p>
            </div>
          </div>
        `
      };

      await transporter.sendMail(mailOptions);
      console.log(`[ADMIN NOTIFIED] Payment check notification sent to Admin Email: ${adminEmail}`);
    } catch (emailErr) {
      console.error('Failed to send admin notification email:', emailErr);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Notify Admin Error:', err);
    res.status(500).json({ error: 'Failed to notify admin' });
  }
});

// 4. Offline Sync Endpoint (PWA POS)
app.post('/api/checkout/offline-sync', async (req, res) => {
  const { orders } = req.body;
  if (!Array.isArray(orders) || orders.length === 0) return res.json({ success: true, message: 'No orders to sync' });

  try {
    for (const orderData of orders) {
      const { items, total, customerName, date, isEvent } = orderData;
      
      // Deduct correct stock for each item based on isEvent mode
      for (const item of items) {
        const product = await prisma.product.findUnique({ where: { id: item.productId } });
        if (!product) continue;
        
        let updatedSizesStr = product.sizes;
        if (product.sizes && item.size) {
          try {
            let sizesObj = JSON.parse(product.sizes);
            if (Array.isArray(sizesObj)) {
              sizesObj = sizesObj.map(s => {
                const sName = typeof s === 'string' ? s : (s.name || s.size);
                if (sName === item.size) {
                  if (typeof s === 'object') {
                    const curStk = typeof s.stock === 'number' ? s.stock : parseInt(s.stock || 0);
                    return { ...s, stock: Math.max(0, curStk - parseInt(item.quantity)) };
                  }
                }
                return s;
              });
              updatedSizesStr = JSON.stringify(sizesObj);
            }
          } catch (e) {
            console.error('Error updating size stock in offline-sync:', e);
          }
        }

        const updatedStock = isEvent ? product.stock : Math.max(0, product.stock - parseInt(item.quantity));
        const updatedEventStock = isEvent ? Math.max(0, product.eventStock - parseInt(item.quantity)) : product.eventStock;

        await prisma.product.update({
          where: { id: product.id },
          data: {
            stock: updatedStock,
            eventStock: updatedEventStock,
            sold: (product.sold || 0) + parseInt(item.quantity),
            sizes: updatedSizesStr
          }
        });
      }

      // Create Order in DB (Marked as Paid/Completed because it's offline POS)
      await prisma.order.create({
        data: {
          id: 'POS-' + Math.random().toString(36).substring(2, 8).toUpperCase(),
          customerName: customerName || 'Offline Customer',
          source: 'Offline POS',
          status: 'Completed',
          paymentMethod: 'Static QRIS / Cash',
          subtotal: total,
          tax: 0,
          total: total,
          date: date ? new Date(date) : new Date(),
          items: {
            create: items.map(item => ({
              productId: item.productId,
              quantity: item.quantity,
              price: item.price,
              size: item.size || null
            }))
          }
        }
      });
    }

    const _io = app.get('io');
    if (_io) _io.emit('stock_updated');

    res.json({ success: true, message: 'Offline orders synced successfully' });
  } catch (error) {
    console.error('Offline sync error:', error);
    res.status(500).json({ error: 'Failed to sync offline orders' });
  }
});

// ==========================
// ACTIVITIES API
// ==========================
const ACTIVITY_FILE = path.join(__dirname, 'activitylogs.json');

app.get('/api/activities', (req, res) => {
  try {
    if (!fs.existsSync(ACTIVITY_FILE)) return res.json([]);
    const data = fs.readFileSync(ACTIVITY_FILE, 'utf8');
    res.json(JSON.parse(data));
  } catch (err) {
    res.status(500).json({ error: 'Failed to read activities' });
  }
});

app.post('/api/activities', (req, res) => {
  try {
    const payload = req.body;
    let logs = [];
    if (fs.existsSync(ACTIVITY_FILE)) {
      const data = fs.readFileSync(ACTIVITY_FILE, 'utf8');
      logs = JSON.parse(data);
    }
    const newAct = {
      id: `act-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      timestamp: payload.timestamp || new Date().toISOString(),
      category: payload.category || 'Sistem',
      title: payload.title || 'Log',
      description: payload.description || '',
      user: payload.user || 'Administrator',
      status: payload.status || 'info'
    };
    logs = [newAct, ...logs].slice(0, 500);
    fs.writeFileSync(ACTIVITY_FILE, JSON.stringify(logs, null, 2));
    
    const _io = app.get('io');
    if (_io) _io.emit('activity_added', newAct);
    
    res.json(newAct);
  } catch (err) {
    res.status(500).json({ error: 'Failed to save activity' });
  }
});

app.delete('/api/activities', (req, res) => {
  try {
    fs.writeFileSync(ACTIVITY_FILE, JSON.stringify([]));
    const _io = app.get('io');
    if (_io) _io.emit('activities_cleared');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to clear activities' });
  }
});

// ==========================
// ORDERS API
// ==========================
app.get('/api/orders/:id', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: {
        items: {
          include: { product: true }
        }
      }
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/orders/:id/payment-status', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id }
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json({
      status: order.status,
      midtransToken: order.midtransToken,
      expiresAt: order.expiresAt,
      total: order.total
    });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Helper function to restore stock
const restoreOrderStock = async (orderId) => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true }
  });
  if (!order || order.status !== 'Pending') return;

  for (const item of order.items) {
    const product = await prisma.product.findUnique({ where: { id: item.productId } });
    if (!product) continue;
    
    let sizesObj = [];
    try { sizesObj = JSON.parse(product.sizes); } catch (e) {}
    
    let newSizes = [...sizesObj];
    if (item.size) {
      const sizeIdx = newSizes.findIndex(s => (typeof s === 'string' ? s : s.name) === item.size);
      if (sizeIdx > -1 && typeof newSizes[sizeIdx] !== 'string') {
        newSizes[sizeIdx].stock += item.quantity;
      }
    }

    await prisma.product.update({
      where: { id: product.id },
      data: {
        stock: product.stock + item.quantity,
        sizes: JSON.stringify(newSizes)
      }
    });
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { status: 'Expired' }
  });
  
  const _io = app.get('io');
    if (_io) _io.emit('stock_updated');
};

app.post('/api/orders/:id/cancel', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order || order.status !== 'Pending') {
      return res.status(400).json({ error: 'Cannot cancel this order' });
    }
    await restoreOrderStock(order.id);
    res.json({ success: true, message: 'Order expired and stock restored' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

function generateOneTimeDeleteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let result = '';
  for (let i = 0; i < 6; i++) {
    result += chars[crypto.randomInt(0, chars.length)];
  }
  return `DEL-${result}`;
}

app.post('/api/orders/delete-key/generate', async (req, res) => {
  try {
    const { passkey, createdBy } = req.body || {};
    const passkeySetting = await prisma.setting.findUnique({ where: { key: 'owner_delete_passkey' } });
    const expectedPasskey = String(passkeySetting?.value || process.env.OWNER_DELETE_PASSKEY || '2005').trim();

    if (String(passkey || '').trim() !== expectedPasskey) {
      return res.status(403).json({ error: 'Passkey owner salah!' });
    }

    let code = generateOneTimeDeleteCode();
    let created = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        created = await prisma.deleteAuthCode.create({
          data: {
            code,
            createdBy: createdBy ? String(createdBy).trim() : 'Owner'
          }
        });
        break;
      } catch (e) {
        code = generateOneTimeDeleteCode();
      }
    }

    if (!created) {
      return res.status(500).json({ error: 'Gagal membuat kode unik, coba lagi.' });
    }

    res.status(201).json({
      code: created.code,
      createdAt: created.createdAt
    });
  } catch (error) {
    console.error('Error generating delete key:', error);
    res.status(500).json({ error: 'Gagal membuat Delete Key.' });
  }
});

app.delete('/api/orders/:id', async (req, res) => {
  try {
    const orderId = req.params.id;
    const rawKey = req.headers['x-delete-key'] || req.body?.deleteKey || req.query?.deleteKey || '';
    const deleteKey = String(rawKey).trim().toUpperCase();

    if (!deleteKey) {
      return res.status(403).json({ error: 'Kode unik (Delete Key) wajib dimasukkan untuk menghapus transaksi.' });
    }

    const claim = await prisma.deleteAuthCode.updateMany({
      where: {
        code: deleteKey,
        isUsed: false
      },
      data: {
        isUsed: true,
        usedAt: new Date(),
        usedForOrderId: orderId
      }
    });

    if (claim.count === 0) {
      return res.status(403).json({ error: 'Kode unik tidak valid atau sudah pernah dipakai.' });
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true }
    });

    if (!order) {
      // Restore unused key if order wasn't found
      await prisma.deleteAuthCode.updateMany({
        where: { code: deleteKey },
        data: { isUsed: false, usedAt: null, usedForOrderId: null }
      });
      return res.status(404).json({ error: 'Order not found' });
    }

    // Restore stock if the order wasn't already expired/cancelled
    if (order.status !== 'Expired' && order.status !== 'Cancelled') {
      for (const item of order.items) {
        const product = await prisma.product.findUnique({ where: { id: item.productId } });
        if (!product) continue;
        
        let sizesObj = [];
        try { sizesObj = JSON.parse(product.sizes); } catch (e) {}
        
        let newSizes = [...sizesObj];
        if (item.size) {
          const sizeIdx = newSizes.findIndex(s => (typeof s === 'string' ? s : s.name) === item.size);
          if (sizeIdx > -1 && typeof newSizes[sizeIdx] !== 'string') {
            newSizes[sizeIdx].stock += item.quantity;
          }
        }

        // If it was completed/shipped, we also need to decrease the 'sold' count
        const wasCompleted = order.status === 'Completed' || order.status === 'Shipped';
        const newSold = Math.max(0, (product.sold || 0) - (wasCompleted ? item.quantity : 0));

        await prisma.product.update({
          where: { id: product.id },
          data: {
            stock: product.stock + item.quantity,
            sold: newSold,
            sizes: JSON.stringify(newSizes)
          }
        });
      }
    }

    // Delete Order Items first due to foreign key
    await prisma.orderItem.deleteMany({
      where: { orderId: orderId }
    });

    // Delete Order
    await prisma.order.delete({
      where: { id: orderId }
    });

    const _io = app.get('io');
    if (_io) _io.emit('stock_updated');

    res.json({ success: true, message: 'Order permanently deleted and stock restored' });
  } catch (error) {
    console.error('Error deleting order:', error);
    res.status(500).json({ error: 'Failed to delete order' });
  }
});

// Background cron endpoint: Check for expired orders (To be called via Hostinger Cron Job)
app.get('/api/cron/expire-orders', async (req, res) => {
  try {
    const expiredOrders = await prisma.order.findMany({
      where: {
        status: 'Pending',
        expiresAt: { lt: new Date() }
      }
    });
    for (const order of expiredOrders) {
      console.log(`Auto-expiring order ${order.id}...`);
      await restoreOrderStock(order.id);
    }
    res.json({ success: true, count: expiredOrders.length, message: 'Expired orders processed' });
  } catch (e) {
    console.error("Cron Error: Failed to expire orders", e);
    res.status(500).json({ error: 'Failed to expire orders' });
  }
});


app.post('/api/orders/:id/ship', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const bitesKeySetting = await prisma.setting.findUnique({ where: { key: 'biteship_api_key' }});
    const BITES_KEY = bitesKeySetting ? bitesKeySetting.value : '';
    
    if (!BITES_KEY || BITES_KEY === 'dummy_biteship_key') {
      return res.status(400).json({ error: 'Biteship API Key is not configured' });
    }

    const postalSetting = await prisma.setting.findUnique({ where: { key: 'store_postal_code' }});
    const originPostal = postalSetting ? postalSetting.value : '40115';

    const addressSetting = await prisma.setting.findUnique({ where: { key: 'store_address' }});
    const originAddress = addressSetting ? addressSetting.value : 'Preyson Moto Company Store';
    const phoneSetting = await prisma.setting.findUnique({ where: { key: 'store_phone' }});
    const originPhone = phoneSetting ? phoneSetting.value : '081234567890';
    const nameSetting = await prisma.setting.findUnique({ where: { key: 'store_name' }});
    const originName = nameSetting ? nameSetting.value : 'Preyson Admin';

    // Call Biteship Create Order API
    const payload = {
      origin_contact_name: originName,
      origin_contact_phone: originPhone,
      origin_address: originAddress,
      origin_postal_code: parseInt(originPostal),
      destination_contact_name: order.customerName,
      destination_contact_phone: order.customerPhone,
      destination_address: order.shippingAddress,
      destination_postal_code: parseInt(order.shippingPostal),
      courier_company: order.shippingCourier.toLowerCase(),
      courier_type: "reg",
      delivery_type: "now",
      items: [
        {
          name: "Preyson Apparel",
          value: order.subtotal,
          weight: 500
        }
      ]
    };

    const biteshipRes = await axios.post('https://api.biteship.com/v1/orders', payload, {
      headers: { authorization: BITES_KEY, 'content-type': 'application/json' }
    });

    const trackingCode = biteshipRes.data.courier.waybill_id;
    const biteshipOrderId = biteshipRes.data.id;

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: { trackingCode, biteshipOrderId, status: 'Shipped' }
    });

    res.json(updatedOrder);
  } catch (error) {
    console.error("Biteship shipment error:", error.response?.data || error.message);
    res.status(500).json({ error: 'Failed to create shipment with Biteship' });
  }
});

// ==========================
// BITESHIP WEBHOOK
// ==========================
app.post('/api/biteship/webhook', async (req, res) => {
  try {
    const payload = req.body;
    console.log("Biteship Webhook Received:", JSON.stringify(payload));
    
    // Asumsikan event tracking.status atau order.status
    const waybill = payload.waybill_id || (payload.courier && payload.courier.waybill_id);
    const biteshipOrderId = payload.order_id || payload.id;
    const biteshipStatus = payload.status; // 'allocated', 'picking_up', 'picked', 'dropping_off', 'delivered', 'cancelled' dll.

    if (biteshipStatus && (waybill || biteshipOrderId)) {
      // Mapping status Biteship ke status toko kita
      let newStatus = null;
      if (['allocated', 'picking_up'].includes(biteshipStatus)) newStatus = 'Siap Dikirim';
      if (['picked', 'dropping_off'].includes(biteshipStatus)) newStatus = 'Dikirim';
      if (['delivered'].includes(biteshipStatus)) newStatus = 'Selesai';
      if (['cancelled', 'rejected', 'returned', 'disposed'].includes(biteshipStatus)) newStatus = 'Cancelled';

      if (newStatus) {
        // Cari order berdasarkan trackingCode atau biteshipOrderId
        const order = await prisma.order.findFirst({
          where: {
            OR: [
              { trackingCode: waybill },
              { biteshipOrderId: biteshipOrderId }
            ]
          }
        });

        if (order && order.status !== newStatus) {
          await prisma.order.update({
            where: { id: order.id },
            data: { status: newStatus }
          });
          console.log(`Order ${order.id} status auto-updated to ${newStatus} via Webhook`);
        }
      }
    }
    
    res.status(200).send('OK');
  } catch (error) {
    console.error("Webhook Error:", error);
    res.status(500).send('Error');
  }
});

// ==========================
// BITESHIP REAL-TIME TRACKING API
// ==========================
app.get('/api/tracking/:waybill', async (req, res) => {
  try {
    const { waybill } = req.params;
    const courier = (req.query.courier || 'jne').toLowerCase();

    const keySetting = await prisma.setting.findUnique({ where: { key: 'biteship_api_key' } });
    const apiKey = keySetting ? keySetting.value : process.env.BITESHIP_API_KEY;

    if (apiKey && apiKey.trim() !== '') {
      try {
        const response = await axios.get(
          `https://api.biteship.com/v1/trackings/${waybill}/courier/${courier}`,
          {
            headers: {
              'Authorization': apiKey,
              'Content-Type': 'application/json'
            }
          }
        );
        if (response.data && response.data.history) {
          return res.json(response.data);
        }
      } catch (apiErr) {
        console.warn("Biteship API call failed or key invalid, serving simulation checkpoints:", apiErr.message);
      }
    }

    const now = new Date();
    const yesterday = new Date(now.getTime() - 20 * 60 * 60 * 1000);
    const twoDaysAgo = new Date(now.getTime() - 44 * 60 * 60 * 1000);

    const mockTracking = {
      success: true,
      message: "Tracking data retrieved successfully",
      courier: {
        company: courier.toUpperCase(),
        driver_name: "Ahmad Rizky (Courier Driver)",
        driver_phone: "0812-9876-5432"
      },
      waybill_id: waybill,
      status: "in_transit",
      history: [
        {
          note: `Paket sedang dalam perjalanan via kurir ${courier.toUpperCase()} menuju kota tujuan (In Transit via Hub Main Center)`,
          updated_at: now.toISOString(),
          status: "in_transit",
          location: "Central Sorting Hub"
        },
        {
          note: `Paket telah dijemput kurir ${courier.toUpperCase()} dari gudang pengirim`,
          updated_at: yesterday.toISOString(),
          status: "picked_up",
          location: "Preyson Warehouse, Subang"
        },
        {
          note: "Pesanan telah diproses dan nomor resi pengiriman dibuat",
          updated_at: twoDaysAgo.toISOString(),
          status: "allocated",
          location: "Preyson Store, Subang"
        }
      ]
    };

    res.json(mockTracking);
  } catch (error) {
    console.error("Tracking error:", error);
    res.status(500).json({ error: "Failed to retrieve package tracking information" });
  }
});

// ==========================
// SETTINGS API
// ==========================
app.get('/api/settings', async (req, res) => {
  try {
    const settings = await prisma.setting.findMany();
    const config = {};
    settings.forEach(s => { config[s.key] = s.value; });
    res.json(config);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/settings', async (req, res) => {
  const settingsObj = req.body;
  try {
    for (const [key, value] of Object.entries(settingsObj)) {
      await prisma.setting.upsert({
        where: { key },
        update: { value: String(value) },
        create: { key, value: String(value) }
      });
    }
    res.json({ message: 'Settings saved successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Checkout config (public keys)
app.get('/api/checkout/config', async (req, res) => {
  try {
    const dokuClientSetting = await prisma.setting.findUnique({ where: { key: 'doku_client_id' }});
    const isProdSetting = await prisma.setting.findUnique({ where: { key: 'doku_is_production' }});
    res.json({
      clientKey: dokuClientSetting ? dokuClientSetting.value : '',
      isProduction: isProdSetting ? isProdSetting.value === 'true' : false
    });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ==========================
// CUSTOMER AUTH & OTP API
// ==========================
const otpStore = new Map();

app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email is required' });

    const cleanEmail = email.trim().toLowerCase();
    
    const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (!user) {
      return res.status(404).json({ error: 'Email address not registered in our system.' });
    }
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000;

    otpStore.set(cleanEmail, {
      code: otpCode,
      expiresAt,
      verified: false
    });

    // Send Real Email using Nodemailer
    const transporter = nodemailer.createTransport({
      host: 'smtp.hostinger.com', 
      port: 465,
      secure: true, // true for 465, false for other ports
      auth: {
        user: 'company@preysonmoto.com',
        pass: 'Subang70!'
      }
    });

    const mailOptions = {
      from: '"PREYSON MOTO COMPANY" <company@preysonmoto.com>',
      to: cleanEmail,
      subject: 'Preyson Moto - Verification Code (OTP)',
      html: `
        <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #111111; color: #ffffff; padding: 0;">
          
          <!-- Header -->
          <div style="background-color: #000000; padding: 30px; text-align: center; border-bottom: 2px solid #333;">
            <h1 style="margin: 0; color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: 2px; text-transform: uppercase;">
              PREYSON<span style="color: #c66a2b;">MOTO</span>
            </h1>
            <p style="margin: 5px 0 0 0; color: #888; font-size: 12px; letter-spacing: 1px;">THE BEST RIDING GEAR</p>
          </div>
          
          <!-- Body -->
          <div style="padding: 40px 30px; background-color: #1a1a1a;">
            <h2 style="margin-top: 0; font-size: 20px; color: #ffffff;">SECURITY VERIFICATION</h2>
            <p style="color: #bbbbbb; line-height: 1.6; font-size: 15px;">
              Ride safe! You are receiving this email because there was a request to reset your password or verify your account at Preyson Moto Company.
            </p>
            
            <p style="color: #bbbbbb; line-height: 1.6; font-size: 15px;">
              Please use the following 6-digit One-Time Password (OTP) to complete your verification process:
            </p>

            <div style="margin: 35px 0; padding: 20px; background-color: #000000; border-left: 4px solid #c66a2b; text-align: center; border-radius: 4px;">
              <span style="font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #c66a2b;">
                ${otpCode}
              </span>
            </div>

            <p style="color: #888888; font-size: 13px; line-height: 1.5; margin-bottom: 0;">
              * This code is only valid for <strong>10 minutes</strong>.<br>
              * Do not share this code with anyone, including Preyson Moto staff.
            </p>
          </div>
          
          <!-- Footer -->
          <div style="background-color: #000000; padding: 25px; text-align: center; border-top: 1px solid #333;">
            <p style="margin: 0; color: #666; font-size: 12px;">
              &copy; ${new Date().getFullYear()} Preyson Moto Company. All rights reserved.<br>
              <a href="https://preysonmoto.com" style="color: #c66a2b; text-decoration: none;">www.preysonmoto.com</a>
            </p>
          </div>
          
        </div>
      `
    };

    await transporter.sendMail(mailOptions);
    console.log(`[AUTH OTP SENT REAL] Email: ${cleanEmail} | OTP Code: ${otpCode}`);

    res.json({
      success: true,
      message: `OTP Code sent to ${cleanEmail}`
    });
  } catch (error) {
    console.error("Send OTP Error:", error);
    res.status(500).json({ error: 'Failed to send OTP code to email' });
  }
});

app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) return res.status(400).json({ error: 'Email and OTP code are required' });

    const cleanEmail = email.trim().toLowerCase();
    const stored = otpStore.get(cleanEmail);

    if (!stored) {
      return res.status(400).json({ error: 'No active OTP request found for this email. Please request a new OTP.' });
    }

    if (Date.now() > stored.expiresAt) {
      otpStore.delete(cleanEmail);
      return res.status(400).json({ error: 'OTP code has expired. Please request a new one.' });
    }

    if (stored.code !== String(otp).trim()) {
      return res.status(400).json({ error: 'Invalid OTP code. Please check and try again.' });
    }

    stored.verified = true;
    res.json({ success: true, message: 'OTP verified successfully' });
  } catch (error) {
    console.error("Verify OTP Error:", error);
    res.status(500).json({ error: 'Failed to verify OTP code' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;
    if (!email || !newPassword) {
      return res.status(400).json({ error: 'Email and new password are required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const stored = otpStore.get(cleanEmail);

    if (otp) {
      if (!stored || stored.code !== String(otp).trim()) {
        return res.status(400).json({ error: 'Invalid or expired OTP code' });
      }
    } else if (!stored || !stored.verified) {
      return res.status(400).json({ error: 'OTP verification required before changing password' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const user = await prisma.user.findFirst({ where: { email: cleanEmail } });
    if (user) {
      await prisma.user.update({
        where: { id: user.id },
        data: { password: hashedPassword }
      });
    }

    otpStore.delete(cleanEmail);

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error("Reset Password Error:", error);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// ==========================
// ACTIVITY LOG API
// ==========================
const ACTIVITIES_FILE = path.join(__dirname, 'activitylogs.json');

const getActivities = () => {
  if (fs.existsSync(ACTIVITIES_FILE)) {
    try {
      const data = fs.readFileSync(ACTIVITIES_FILE, 'utf8');
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) return parsed;
    } catch (e) {
      console.error('Error reading activities file:', e);
    }
  }
  return [];
};

const saveActivities = (activities) => {
  try {
    fs.writeFileSync(ACTIVITIES_FILE, JSON.stringify(activities, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving activities file:', e);
  }
};

app.get('/api/activities', (req, res) => {
  try {
    const activities = getActivities();
    res.json(activities);
  } catch (error) {
    console.error('Error fetching activities:', error);
    res.status(500).json({ error: 'Failed to fetch activities' });
  }
});

app.post('/api/activities', (req, res) => {
  try {
    const { category, title, description, user, status, timestamp } = req.body;
    const newActivity = {
      id: `act-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      timestamp: timestamp || new Date().toISOString(),
      category: category || 'Sistem',
      title: title || 'Aktivitas Admin',
      description: description || '',
      user: user || 'Administrator',
      status: status || 'info'
    };

    const current = getActivities();
    const updated = [newActivity, ...current].slice(0, 500);
    saveActivities(updated);

    const io = req.app.get('io');
    if (io) {
      io.emit('activity_added', newActivity);
    }

    res.json(newActivity);
  } catch (error) {
    console.error('Error creating activity log:', error);
    res.status(500).json({ error: 'Failed to save activity log' });
  }
});

app.delete('/api/activities', (req, res) => {
  try {
    saveActivities([]);
    const io = req.app.get('io');
    if (io) {
      io.emit('activities_cleared');
    }
    res.json({ message: 'Activities cleared successfully' });
  } catch (error) {
    console.error('Error clearing activities:', error);
    res.status(500).json({ error: 'Failed to clear activities' });
  }
});

// ================= POS SHIFT (BUKA / TUTUP KASIR) =================
async function computeShiftSummary(shift) {
  const dateFilter = shift.closedAt
    ? { gte: shift.openedAt, lte: shift.closedAt }
    : { gte: shift.openedAt };

  const orders = await prisma.order.findMany({
    where: {
      source: 'POS',
      status: { not: 'Cancelled' },
      date: dateFilter
    },
    select: {
      id: true,
      total: true,
      paymentMethod: true,
      date: true,
      items: {
        select: {
          productId: true,
          quantity: true,
          price: true,
          size: true,
          product: {
            select: {
              name: true,
              sku: true
            }
          }
        }
      }
    }
  });

  let totalCashSales = 0;
  let totalQrisSales = 0;
  let totalEcommerceSales = 0;
  let cashCount = 0;
  let qrisCount = 0;
  let ecommerceCount = 0;
  let totalItemsSold = 0;

  const soldItemsMap = new Map();

  for (const ord of orders) {
    const method = String(ord.paymentMethod || '').toUpperCase();
    const amount = Number(ord.total) || 0;
    if (method === 'CASH') {
      totalCashSales += amount;
      cashCount += 1;
    } else if (method === 'QRIS') {
      totalQrisSales += amount;
      qrisCount += 1;
    } else if (method === 'ECOMMERCE') {
      totalEcommerceSales += amount;
      ecommerceCount += 1;
    }

    for (const item of ord.items || []) {
      const qty = Number(item.quantity) || 0;
      const price = Number(item.price) || 0;
      const size = item.size || 'OS';
      const name = item.product?.name || `Product #${item.productId}`;
      const sku = item.product?.sku || '';
      const key = `${item.productId}::${size}::${price}`;

      totalItemsSold += qty;

      if (soldItemsMap.has(key)) {
        const existing = soldItemsMap.get(key);
        existing.quantity += qty;
        existing.total += qty * price;
      } else {
        soldItemsMap.set(key, {
          productId: item.productId,
          name,
          sku,
          size,
          unitPrice: price,
          quantity: qty,
          total: qty * price
        });
      }
    }
  }

  const soldItems = Array.from(soldItemsMap.values()).sort((a, b) => b.quantity - a.quantity || b.total - a.total);

  const cashLogs = shift.cashLogs || [];
  let totalCashIn = 0;
  let totalCashOut = 0;
  for (const log of cashLogs) {
    const amount = Number(log.amount) || 0;
    if (String(log.type).toUpperCase() === 'IN') totalCashIn += amount;
    else totalCashOut += amount;
  }

  const openingCash = Number(shift.openingCash) || 0;
  const expectedCash = openingCash + totalCashSales + totalCashIn - totalCashOut;

  return {
    totalCashSales,
    totalQrisSales,
    totalEcommerceSales,
    cashCount,
    qrisCount,
    ecommerceCount,
    totalAllSales: totalCashSales + totalQrisSales + totalEcommerceSales,
    totalCashIn,
    totalCashOut,
    transactionCount: orders.length,
    totalItemsSold,
    soldItems,
    expectedCash
  };
}

app.get('/api/pos/shifts/current', async (req, res) => {
  try {
    const activeShift = await prisma.posShift.findFirst({
      where: { status: 'OPEN' },
      orderBy: { openedAt: 'desc' },
      include: {
        cashLogs: { orderBy: { createdAt: 'desc' } }
      }
    });

    if (!activeShift) {
      return res.json({ shift: null });
    }

    const summary = await computeShiftSummary(activeShift);
    res.json({ shift: { ...activeShift, summary } });
  } catch (error) {
    console.error('Error fetching current POS shift:', error);
    res.status(500).json({ error: 'Failed to fetch current POS shift' });
  }
});

app.get('/api/pos/shifts', async (req, res) => {
  try {
    const shifts = await prisma.posShift.findMany({
      orderBy: { openedAt: 'desc' },
      take: 50,
      include: {
        cashLogs: { orderBy: { createdAt: 'desc' } }
      }
    });
    res.json(shifts);
  } catch (error) {
    console.error('Error fetching POS shifts:', error);
    res.status(500).json({ error: 'Failed to fetch POS shifts' });
  }
});

app.get('/api/pos/shifts/:id', async (req, res) => {
  try {
    const shiftId = parseInt(req.params.id, 10);
    if (!shiftId || isNaN(shiftId)) {
      return res.status(400).json({ error: 'Invalid shift ID' });
    }

    const shift = await prisma.posShift.findUnique({
      where: { id: shiftId },
      include: {
        cashLogs: { orderBy: { createdAt: 'desc' } }
      }
    });
    if (!shift) {
      return res.status(404).json({ error: 'Shift tidak ditemukan.' });
    }

    const summary = await computeShiftSummary(shift);
    res.json({ shift: { ...shift, summary } });
  } catch (error) {
    console.error('Error fetching POS shift detail:', error);
    res.status(500).json({ error: 'Failed to fetch POS shift detail' });
  }
});

app.post('/api/pos/shifts/open', async (req, res) => {
  try {
    const { cashierName, openingCash, openingNote, openedBy } = req.body;
    const trimmedName = String(cashierName || '').trim();
    if (!trimmedName) {
      return res.status(400).json({ error: 'Nama kasir wajib diisi.' });
    }

    const existingOpen = await prisma.posShift.findFirst({
      where: { status: 'OPEN' },
      include: { cashLogs: { orderBy: { createdAt: 'desc' } } }
    });
    if (existingOpen) {
      const summary = await computeShiftSummary(existingOpen);
      return res.status(409).json({
        error: 'Masih ada shift kasir yang aktif. Tutup shift sebelumnya terlebih dahulu.',
        shift: { ...existingOpen, summary }
      });
    }

    const newShift = await prisma.posShift.create({
      data: {
        cashierName: trimmedName,
        openedBy: openedBy || trimmedName,
        openingCash: Math.max(0, Number(openingCash) || 0),
        openingNote: openingNote ? String(openingNote).trim() : null,
        status: 'OPEN'
      },
      include: { cashLogs: true }
    });

    const summary = await computeShiftSummary(newShift);
    res.status(201).json({ shift: { ...newShift, summary } });
  } catch (error) {
    console.error('Error opening POS shift:', error);
    res.status(500).json({ error: 'Failed to open POS shift' });
  }
});

app.post('/api/pos/shifts/:id/cash-log', async (req, res) => {
  try {
    const shiftId = parseInt(req.params.id, 10);
    const { type, amount, note, createdBy } = req.body;
    const normalizedType = String(type || '').toUpperCase();
    const numAmount = Number(amount);

    if (!shiftId || isNaN(shiftId)) {
      return res.status(400).json({ error: 'Invalid shift ID' });
    }
    if (normalizedType !== 'IN' && normalizedType !== 'OUT') {
      return res.status(400).json({ error: 'Tipe kas harus IN atau OUT.' });
    }
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ error: 'Nominal harus lebih dari 0.' });
    }

    const shift = await prisma.posShift.findUnique({ where: { id: shiftId } });
    if (!shift || shift.status !== 'OPEN') {
      return res.status(400).json({ error: 'Shift tidak ditemukan atau sudah ditutup.' });
    }

    await prisma.posCashLog.create({
      data: {
        shiftId,
        type: normalizedType,
        amount: numAmount,
        note: note ? String(note).trim() : null,
        createdBy: createdBy || shift.cashierName
      }
    });

    const updatedShift = await prisma.posShift.findUnique({
      where: { id: shiftId },
      include: { cashLogs: { orderBy: { createdAt: 'desc' } } }
    });
    const summary = await computeShiftSummary(updatedShift);
    res.json({ shift: { ...updatedShift, summary } });
  } catch (error) {
    console.error('Error creating POS cash log:', error);
    res.status(500).json({ error: 'Failed to save cash log' });
  }
});

app.post('/api/pos/shifts/:id/close', async (req, res) => {
  try {
    const shiftId = parseInt(req.params.id, 10);
    const { closingCash, closingNote, closedBy } = req.body;

    if (!shiftId || isNaN(shiftId)) {
      return res.status(400).json({ error: 'Invalid shift ID' });
    }

    const shift = await prisma.posShift.findUnique({
      where: { id: shiftId },
      include: { cashLogs: { orderBy: { createdAt: 'desc' } } }
    });
    if (!shift) {
      return res.status(404).json({ error: 'Shift tidak ditemukan.' });
    }
    if (shift.status === 'CLOSED') {
      return res.status(400).json({ error: 'Shift sudah ditutup sebelumnya.' });
    }

    const closedAt = new Date();
    const summary = await computeShiftSummary({ ...shift, closedAt });
    const actualCash = Math.max(0, Number(closingCash) || 0);
    const difference = actualCash - summary.expectedCash;

    const closedShift = await prisma.posShift.update({
      where: { id: shiftId },
      data: {
        status: 'CLOSED',
        closedAt,
        closedBy: closedBy || shift.cashierName,
        closingCash: actualCash,
        expectedCash: summary.expectedCash,
        difference,
        totalCashSales: summary.totalCashSales,
        totalQrisSales: summary.totalQrisSales,
        totalEcommerceSales: summary.totalEcommerceSales,
        totalCashIn: summary.totalCashIn,
        totalCashOut: summary.totalCashOut,
        transactionCount: summary.transactionCount,
        closingNote: closingNote ? String(closingNote).trim() : null
      },
      include: { cashLogs: { orderBy: { createdAt: 'desc' } } }
    });

    res.json({ shift: { ...closedShift, summary } });
  } catch (error) {
    console.error('Error closing POS shift:', error);
    res.status(500).json({ error: 'Failed to close POS shift' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// Catch-All JSON 404 Handler for API routes
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  next();
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server is running on port ${PORT}`);
});

module.exports = app;
