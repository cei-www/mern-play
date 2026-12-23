const express = require('express');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const pool = require('../db');

const router = express.Router();
const oauthClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

async function ensureUsersTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      google_sub VARCHAR(255) NOT NULL UNIQUE,
      email VARCHAR(255) NOT NULL,
      name VARCHAR(255),
      picture TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}

router.get('/google', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');

  req.session.oauthState = state;
  req.session.codeVerifier = codeVerifier;

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: process.env.GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

router.get('/google/callback', async (req, res) => {
  try {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`Google OAuth error: ${error}`);

    if (!state || state !== req.session.oauthState) {
      return res.status(400).send('Invalid OAuth state');
    }

    const codeVerifier = req.session.codeVerifier;
    delete req.session.oauthState;
    delete req.session.codeVerifier;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        code,
        code_verifier: codeVerifier,
        grant_type: 'authorization_code',
        redirect_uri: process.env.GOOGLE_REDIRECT_URI,
      }),
    });

    const tokens = await tokenRes.json();
    if (!tokens.id_token) {
      console.error('Token exchange failed:', tokens);
      return res.status(401).send('Failed to exchange code for ID token');
    }

    const ticket = await oauthClient.verifyIdToken({
      idToken: tokens.id_token,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const { sub, email, email_verified, name, picture, hd } = payload;

    const emailDomain = email?.split('@')[1]?.toLowerCase();
    const allowedDomain = (process.env.ALLOWED_DOMAIN || '').toLowerCase();

    if (!email_verified || (emailDomain !== allowedDomain && hd !== allowedDomain)) {
      return res.status(403).json({
        error: 'Forbidden: unverified email or domain not allowed',
      });
    }

    await ensureUsersTable();
    await pool.query(
      `INSERT INTO users (google_sub, email, name, picture)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         email = VALUES(email),
         name = VALUES(name),
         picture = VALUES(picture)`,
      [sub, email, name || null, picture || null]
    );

    const [rows] = await pool.query('SELECT * FROM users WHERE google_sub = ?', [sub]);
    const user = rows[0];

    req.session.userId = user.id;
    req.session.user = { id: user.id, email: user.email, name: user.name };

    res.redirect('/auth/me');
  } catch (err) {
    console.error('Callback error:', err);
    res.status(500).send('Authentication failed');
  }
});

router.get('/me', (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ loggedIn: false });
  }
  res.json({ loggedIn: true, user: req.session.user });
});

router.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: 'Logout failed' });
    res.clearCookie('connect.sid');
    res.status(200).json({ message: 'Logged out' });
  });
});

module.exports = router;