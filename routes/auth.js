// routes/auth.js
const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const { generateUniqueUsername } = require('../utils/usernameGenerator');
const { initFirebaseAdmin } = require('../config/firebaseAdmin');

const JWT_SECRET =
  process.env.JWT_SECRET || 'super_secure_jwt_secret_key_change_in_production_2026';

function normalizePhone(phone, defaultCountryCode = '91') {
  const rawPhone = (phone || '').trim();
  if (!rawPhone) {
    return { rawPhone: '', digitsOnly: '', e164Phone: null };
  }

  const digitsOnly = rawPhone.replace(/\D/g, '');
  if (!digitsOnly) {
    return { rawPhone, digitsOnly: '', e164Phone: null };
  }

  let e164Phone;
  if (rawPhone.startsWith('+')) {
    e164Phone = `+${digitsOnly}`;
  } else if (digitsOnly.length === 10) {
    e164Phone = `+${defaultCountryCode}${digitsOnly}`;
  } else if (digitsOnly.length > 10 && digitsOnly.startsWith(defaultCountryCode)) {
    e164Phone = `+${digitsOnly}`;
  } else {
    e164Phone = `+${digitsOnly}`;
  }

  return { rawPhone, digitsOnly, e164Phone };
}

function handlePgUniqueError(err, res, fallbackMessage) {
  if (err && err.code === '23505') {
    const detail = `${err.detail || ''} ${err.constraint || ''}`.toLowerCase();
    if (detail.includes('phone')) {
      return res.status(409).json({ error: 'Is mobile number se pehle hi account bana hua hai.' });
    }
    if (detail.includes('email')) {
      return res.status(409).json({ error: 'Is email se pehle hi account bana hua hai.' });
    }
    if (detail.includes('username')) {
      return res.status(409).json({ error: 'Yeh username pehle se liya ja chuka hai.' });
    }
  }
  return res.status(500).json({ error: fallbackMessage });
}

// --- 1. SIGN UP ROUTE (Email & Password based) ---
router.post('/signup', async (req, res) => {
  try {
    const {
      first_name,
      last_name,
      name,
      username,
      email,
      password,
      phone,
      role = 'rider',
      photo_url,
    } = req.body;

    let fName = (first_name || '').trim();
    let lName = (last_name || '').trim();

    if (!fName && name) {
      const parts = name.trim().split(' ');
      fName = parts[0] || '';
      lName = parts.slice(1).join(' ') || '';
    }

    if (!fName || !email || !password) {
      return res.status(400).json({ error: 'First name, email aur password anivarya hain!' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const existingUser = await db.query('SELECT id FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (existingUser.rows.length > 0) {
      return res.status(400).json({ error: 'Is email se pehle hi account bana hua hai.' });
    }

    const { rawPhone, digitsOnly, e164Phone } = normalizePhone(phone);
    if (e164Phone) {
      const phoneCandidates = Array.from(
        new Set([e164Phone, rawPhone, digitsOnly].filter(Boolean))
      );

      const existingPhone = await db.query(
        'SELECT id FROM users WHERE phone = ANY($1::text[])',
        [phoneCandidates]
      );
      if (existingPhone.rows.length > 0) {
        return res.status(409).json({
          error: 'Is mobile number se pehle hi account bana hua hai.',
        });
      }
    }

    const fullName = `${fName} ${lName}`.trim();
    let finalUsername = '';

    if (username && username.trim()) {
      const cleanUsername = username.trim().toLowerCase();
      const existingUsername = await db.query(
        'SELECT id FROM users WHERE LOWER(username) = $1',
        [cleanUsername]
      );
      if (existingUsername.rows.length > 0) {
        return res.status(409).json({
          error: 'Yeh username pehle se liya ja chuka hai. Kripya doosra chunein.',
        });
      }
      finalUsername = cleanUsername;
    } else {
      finalUsername = await generateUniqueUsername(fName);
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const insertQuery = `
      INSERT INTO users (
        name,
        first_name,
        last_name,
        username,
        email,
        password_hash,
        phone,
        role,
        is_verified,
        profile_image_url
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9)
      RETURNING id, name, first_name, last_name, username, email, phone, role, is_verified, profile_image_url, created_at;
    `;

    const newUser = await db.query(insertQuery, [
      fullName,
      fName,
      lName || null,
      finalUsername,
      cleanEmail,
      hashedPassword,
      e164Phone,
      role,
      photo_url || null,
    ]);

    const createdUser = newUser.rows[0];
    const token = jwt.sign(
      { userId: createdUser.id, role: createdUser.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(201).json({
      success: true,
      message: 'Account safalta se ban gaya!',
      token,
      user: createdUser,
    });
  } catch (err) {
    console.error('Signup error:', err);
    return handlePgUniqueError(err, res, 'Server Error during signup');
  }
});

// --- 2. USER LOGIN (Email & Password) ---
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Please provide Email and Password' });
    }

    const userRes = await db.query(
      'SELECT * FROM users WHERE LOWER(email) = LOWER($1)',
      [email.trim()]
    );

    if (userRes.rows.length === 0) {
      return res.status(400).json({ error: 'User nahi mila!' });
    }

    const user = userRes.rows[0];
    const storedHash = user.password_hash || user.password;

    if (!storedHash) {
      return res.status(400).json({ error: 'Invalid user credentials' });
    }

    let passwordMatches = false;
    if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$')) {
      passwordMatches = await bcrypt.compare(password, storedHash);
    } else {
      passwordMatches = password === storedHash;
    }

    if (!passwordMatches) {
      return res.status(400).json({ error: 'Galat password entered!' });
    }

    const token = jwt.sign(
      { userId: user.id, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    delete user.password_hash;
    delete user.password;

    return res.json({
      success: true,
      message: 'Logged in successfully!',
      token,
      user,
    });
  } catch (err) {
    console.error('Login error:', err.message);
    return res.status(500).json({ error: 'Server Error during login' });
  }
});

// --- 2.1 PHONE OTP: SEND OTP ---
router.post('/send-otp', async (req, res) => {
  try {
    const { phone } = req.body;
    const { rawPhone, digitsOnly, e164Phone } = normalizePhone(phone);
    if (!e164Phone || digitsOnly.length < 10) {
      return res.status(400).json({ error: 'Kripya valid 10-digit mobile number enter karein.' });
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    const candidates = Array.from(new Set([e164Phone, rawPhone, digitsOnly].filter(Boolean)));
    const userCheck = await db.query(
      'SELECT id FROM users WHERE phone = ANY($1::text[])',
      [candidates]
    );
    const userId = userCheck.rows.length > 0 ? userCheck.rows[0].id : null;

    await db.query(
      `INSERT INTO phone_otps (user_id, phone, otp, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (phone)
       DO UPDATE SET user_id = $1, otp = $3, expires_at = $4, created_at = NOW()`,
      [userId, e164Phone, otp, expiresAt]
    );

    console.log(`📱 [OTP] Phone: ${e164Phone} | Code: ${otp} | UserID: ${userId || 'New User'}`);

    return res.status(200).json({
      success: true,
      message: 'OTP Successfully Sent.',
      ...(process.env.NODE_ENV !== 'production' && { dev_otp: otp }),
    });
  } catch (error) {
    console.error('Send OTP error:', error);
    return res.status(500).json({ error: 'OTP bhejne mein server error aaya' });
  }
});

// --- 2.2 PHONE OTP: VERIFY OTP / FIREBASE ID TOKEN ---
router.post('/verify-otp', async (req, res) => {
  const { phone, otp, firebase_verified, idToken } = req.body;
  const { rawPhone, digitsOnly, e164Phone } = normalizePhone(phone);

  if (!e164Phone || digitsOnly.length < 10) {
    return res.status(400).json({ error: 'Please Enter valid mobile number.' });
  }

  let verifiedPhone = e164Phone;

  if (firebase_verified) {
    if (!idToken) {
      return res.status(401).json({ error: 'Firebase ID token is required.' });
    }
    try {
      const admin = initFirebaseAdmin();
      const decoded = await admin.auth().verifyIdToken(idToken);
      const tokenPhone = (decoded.phone_number || '').replace(/\s+/g, '');

      if (!tokenPhone || tokenPhone !== e164Phone) {
        return res.status(401).json({ error: 'Phone number does not match Firebase token.' });
      }
      verifiedPhone = tokenPhone;
    } catch (err) {
      console.error('Firebase token verification failed:', err.message);
      return res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
    }
  } else {
    if (!otp) {
      return res.status(400).json({ error: 'Please Enter OTP.' });
    }
    const otpCandidates = Array.from(new Set([e164Phone, rawPhone, digitsOnly].filter(Boolean)));
    const otpRes = await db.query(
      `SELECT * FROM phone_otps WHERE phone = ANY($1::text[]) AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`,
      [otpCandidates]
    );
    if (otpRes.rows.length === 0 || otpRes.rows[0].otp !== otp.toString().trim()) {
      return res.status(400).json({ error: 'Invalid ya expired OTP hai.' });
    }
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const lookupCandidates = Array.from(
      new Set([verifiedPhone, e164Phone, rawPhone, digitsOnly].filter(Boolean))
    );
    const userRes = await client.query(
      `SELECT * FROM users WHERE phone = ANY($1::text[])`,
      [lookupCandidates]
    );

    if (userRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        requires_signup: true,
        error: 'Account nahi mila. Kripya pehle signup karein.',
      });
    }

    const user = userRes.rows[0];

    if (user.is_banned) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: user.ban_reason || 'Aapka account suspend hai. Support team se contact karein.',
      });
    }

    if (!firebase_verified) {
      const otpCandidates = Array.from(new Set([e164Phone, rawPhone, digitsOnly].filter(Boolean)));
      await client.query(`DELETE FROM phone_otps WHERE phone = ANY($1::text[])`, [otpCandidates]);
    }

    await client.query('COMMIT');

    const token = jwt.sign(
      { userId: user.id, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    delete user.password_hash;
    delete user.password;
    delete user.mpin_hash;

    return res.status(200).json({
      success: true,
      message: 'Phone login safal raha!',
      token,
      user,
      is_mpin_set: false,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Verify OTP error:', error);
    return res.status(500).json({ error: 'OTP verify karte waqt error aaya' });
  } finally {
    client.release();
  }
});

// --- 3. CHECK USERNAME AVAILABILITY ---
router.get('/check-username/:username', async (req, res) => {
  try {
    const requestedUsername = req.params.username.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,25}$/.test(requestedUsername)) {
      return res.status(400).json({
        available: false,
        error: 'Username 3 se 25 characters ka hona chahiye aur keval a-z, 0-9, _ allowed hain.',
      });
    }

    const check = await db.query('SELECT id FROM users WHERE LOWER(username) = $1', [requestedUsername]);
    return res.status(200).json({ available: check.rows.length === 0 });
  } catch (err) {
    return res.status(500).json({ error: 'Username check karte waqt error aaya' });
  }
});

// --- 4. GET USER PROFILE ---
router.get('/user/:id', async (req, res) => {
  try {
    const userId = req.params.id;
    const user = await db.query(
      `SELECT id, name, first_name, last_name, username, email, phone, role, profile_image_url, is_verified, created_at
       FROM users WHERE id = $1`,
      [userId]
    );

    if (user.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(user.rows[0]);
  } catch (err) {
    console.error('Fetch profile error:', err.message);
    res.status(500).json({ error: 'Server Error' });
  }
});

// --- 5. GET USER'S AVERAGE RATING ---
router.get('/user/:id/rating', async (req, res) => {
  const userId = req.params.id;
  try {
    const result = await db.query(
      `SELECT
         COALESCE(ROUND(AVG(rating)::numeric, 1), 5.0) AS average_rating,
         COUNT(id) AS total_reviews
       FROM reviews
       WHERE reviewed_user_id = $1`,
      [userId]
    );

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Database Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch user rating' });
  }
});

// --- 6. UPLOAD / REQUEST DRIVER VERIFICATION ---
router.post('/verify-driver', async (req, res) => {
  try {
    const { user_id, document_url } = req.body;
    const result = await db.query(
      `UPDATE users
       SET verification_status = 'pending', profile_image_url = COALESCE($1, profile_image_url)
       WHERE id = $2
       RETURNING id, name, email, role, verification_status`,
      [document_url, user_id]
    );
    res.json({ message: 'ID submitted for review!', user: result.rows[0] });
  } catch (err) {
    console.error('Verify driver error:', err.message);
    res.status(500).json({ error: 'Server Error' });
  }
});

// --- 7. SAVE PUSH TOKEN ---
router.post('/save-push-token', async (req, res) => {
  try {
    const { user_id, push_token } = req.body;
    await db.query('UPDATE users SET push_token = $1 WHERE id = $2', [push_token, user_id]);
    res.json({ message: 'Push token saved!' });
  } catch (err) {
    console.error('Save push token error:', err.message);
    res.status(500).json({ error: 'Server Error' });
  }
});

// --- 8. UPDATE USER PROFILE ---
router.put('/profile/:id', async (req, res) => {
  try {
    const userId = req.params.id;
    const { name, first_name, last_name, phone } = req.body;
    const normalizedUpdatePhone = phone ? normalizePhone(phone).e164Phone : null;

    const updatedUser = await db.query(
      `UPDATE users
       SET name = COALESCE($1, name),
           first_name = COALESCE($2, first_name),
           last_name = COALESCE($3, last_name),
           phone = COALESCE($4, phone)
       WHERE id = $5
       RETURNING id, name, first_name, last_name, username, email, phone, role, verification_status`,
      [name, first_name, last_name, normalizedUpdatePhone, userId]
    );

    if (updatedUser.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ message: 'Profile updated successfully!', user: updatedUser.rows[0] });
  } catch (err) {
    console.error('Database Error:', err.message);
    return handlePgUniqueError(err, res, 'Server Error');
  }
});

// --- 9. FORGOT PASSWORD ---
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email || !email.trim()) {
    return res.status(400).json({ error: 'Email is required.' });
  }

  try {
    const userCheck = await db.query(
      'SELECT id, email FROM users WHERE LOWER(email) = LOWER($1)',
      [email.trim()]
    );

    if (userCheck.rows.length === 0) {
      return res.status(404).json({ error: 'This email is not registered with us.' });
    }

    const userId = userCheck.rows[0].id;
    const resetOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiry = new Date(Date.now() + 15 * 60 * 1000);

    await db.query(
      'UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3',
      [resetOtp, expiry, userId]
    );

    console.log(`\n🔑 PASSWORD RESET OTP for ${email.trim()}: ${resetOtp}\n`);

    res.json({
      success: true,
      message: 'A 6-digit OTP has been generated. Check backend logs or email.',
    });
  } catch (err) {
    console.error('Forgot password error:', err.message);
    res.status(500).json({ error: 'Server error during password recovery.' });
  }
});

// --- 10. RESET PASSWORD ---
router.post('/reset-password', async (req, res) => {
  const { email, otp, new_password } = req.body;

  if (!email || !otp || !new_password) {
    return res.status(400).json({ error: 'Email, OTP, and new password are required.' });
  }

  if (new_password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
  }

  try {
    const userRes = await db.query(
      'SELECT id, reset_token, reset_token_expiry FROM users WHERE LOWER(email) = LOWER($1)',
      [email.trim()]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid user request.' });
    }

    const user = userRes.rows[0];

    if (!user.reset_token || user.reset_token !== otp.trim()) {
      return res.status(400).json({ error: 'Invalid OTP entered.' });
    }

    if (new Date() > new Date(user.reset_token_expiry)) {
      return res.status(400).json({ error: 'OTP has expired. Please request a new one.' });
    }

    const hashedPassword = await bcrypt.hash(new_password, 10);

    await db.query(
      'UPDATE users SET password_hash = $1, reset_token = NULL, reset_token_expiry = NULL WHERE id = $2',
      [hashedPassword, user.id]
    );

    res.json({
      success: true,
      message: 'Password reset successful! You can now log in.',
    });
  } catch (err) {
    console.error('Reset password error:', err.message);
    res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// --- 11. MPIN LOGIN ROUTE ---
router.post('/mpin-login', async (req, res) => {
  try {
    const { userId, mpin } = req.body;
    if (!userId || !mpin) {
      return res.status(400).json({ error: 'User ID and MPIN are required.' });
    }

    const userRes = await db.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const user = userRes.rows[0];

    if (!user.mpin_hash) {
      return res.status(401).json({ error: 'MPIN not set up for this user.' });
    }

    const isMpinValid = await bcrypt.compare(mpin.trim(), user.mpin_hash);
    if (!isMpinValid) {
      return res.status(401).json({ error: 'Invalid MPIN entered.' });
    }

    const token = jwt.sign(
      { userId: user.id, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    delete user.password_hash;
    delete user.password;
    delete user.mpin_hash;

    return res.json({
      success: true,
      message: 'MPIN verified successfully!',
      token,
      user,
    });
  } catch (err) {
    console.error('MPIN login error:', err.message);
    return res.status(500).json({ error: 'Server Error during MPIN login' });
  }
});

// --- 12. BIOMETRIC LOGIN ROUTE ---
router.post('/biometric-login', async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) {
      return res.status(400).json({ error: 'User ID is required.' });
    }

    const userRes = await db.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const user = userRes.rows[0];

    if (user.is_biometric_enabled === false) {
      return res.status(403).json({ error: 'Biometric login is disabled by user in settings.' });
    }

    const token = jwt.sign(
      { userId: user.id, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    delete user.password_hash;
    delete user.password;
    delete user.mpin_hash;

    return res.json({
      success: true,
      message: 'Biometric session initialized successfully!',
      token,
      user,
    });
  } catch (err) {
    console.error('Biometric login error:', err.message);
    return res.status(500).json({ error: 'Server Error during biometric login' });
  }
});

module.exports = router;