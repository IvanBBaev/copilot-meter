// SPDX-License-Identifier: GPL-3.0-only
// Regenerates contributes.configuration in package.json from settings.js.
'use strict';

const fs = require('fs');
const path = require('path');
const { contributedProperties } = require('../settings');

const file = path.join(__dirname, '..', 'package.json');
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
pkg.contributes.configuration = { title: 'Copilot Spend Guard', properties: contributedProperties() };
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`Wrote ${Object.keys(pkg.contributes.configuration.properties).length} settings to package.json`);
