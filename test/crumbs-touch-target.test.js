'use strict';
// The breadcrumbs are a finger's target on a touch screen (12-09, UI note #428: Cities and Pune hit at 40 x 17 and 38 x 17).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'tours.css'), 'utf8');
assert.match(css, /@media \(pointer: coarse\) \{ \.crumbs a \{[^}]*min-height: 44px; min-width: 44px; \} \}/);
console.log('crumbs-touch-target: the breadcrumbs are 44 px on a touch screen: passed');
