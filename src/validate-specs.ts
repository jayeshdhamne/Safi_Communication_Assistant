// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  deriveReceptionistTemplate,
  formatAjvErrors,
  validateBusinessDescriptionFile,
  validateBusinessSchema,
  validateEventSchema,
  validatePhoneReportSchema,
  validatePhoneTemplateFile,
  validateReceptionistTemplate,
} from './schemas.js';

const root = process.cwd();
const specsDir = path.join(root, 'specs');

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

const business = readJson(path.join(specsDir, 'lotus-ai-works.business.json')) as {
  facts: Array<{ title: string; text: string }>;
};
if (!validateBusinessSchema(business)) {
  console.error('Business JSON failed schema:', formatAjvErrors(validateBusinessSchema.errors));
  process.exit(1);
}
console.log('PASS: lotus-ai-works.business.json passes business.schema.json');

const template = readJson(path.join(specsDir, 'lotus-front-desk.receptionist-template.json')) as {
  knowledge: Array<{ title: string; text: string }>;
};
validateReceptionistTemplate(template);
console.log('PASS: lotus-front-desk.receptionist-template.json passes receptionist-template.schema.json');

if (template.knowledge.length !== business.facts.length) {
  throw new Error('Template knowledge length does not match business facts length.');
}
for (let i = 0; i < business.facts.length; i += 1) {
  if (
    template.knowledge[i].title !== business.facts[i].title ||
    template.knowledge[i].text !== business.facts[i].text
  ) {
    throw new Error(`Knowledge item ${i} does not match business fact word-for-word.`);
  }
}
console.log('PASS: All 7 template knowledge items match lotus-ai-works.business.json word-for-word');

const sampleEvent = {
  event_guid: '0193b89c-8b6a-7000-8000-000000000001',
  time: '2026-12-10T14:05:09.120Z',
  service: 'communication-assistant',
  name: 'receptionist.created',
  outcome: 'ok',
  template_guid: '0193b89c-8b6a-7000-8000-000000000002',
  instance_guid: '0193b89c-8b6a-7000-8000-000000000003',
  actor_guid: '0193b89c-8b6a-7000-8000-000000000004',
  trace_id: null,
  data: {},
};
if (!validateEventSchema(sampleEvent)) {
  console.error('Sample event failed schema:', formatAjvErrors(validateEventSchema.errors));
  process.exit(1);
}
console.log('PASS: event.schema.json validated');

for (const yamlSpec of [
  { filePath: path.join(specsDir, 'instantiation.openapi.yaml'), expectedVersion: '3.1.0' },
  { filePath: path.join(specsDir, 'phone.openapi.yaml'), expectedVersion: '3.2.0' },
  { filePath: path.join(root, 'communication-assistant.openapi.yaml'), expectedVersion: '3.2.0' },
]) {
  const doc = yaml.load(fs.readFileSync(yamlSpec.filePath, 'utf8')) as {
    openapi?: string;
    paths?: Record<string, unknown>;
  };
  if (!doc || doc.openapi !== yamlSpec.expectedVersion || !doc.paths) {
    throw new Error(`Invalid OpenAPI ${yamlSpec.expectedVersion} file: ${yamlSpec.filePath}`);
  }
  console.log(
    `PASS: ${path.basename(yamlSpec.filePath)} parsed (OpenAPI ${doc.openapi}, ${Object.keys(doc.paths).length} paths)`,
  );
}

for (const customerName of ['marigold-tailors', 'cedar-lane-bookkeeping']) {
  const custBusiness = validateBusinessDescriptionFile(
    readJson(path.join(specsDir, `${customerName}.business.json`)),
  );
  console.log(`PASS: ${customerName}.business.json passes business.schema.json`);

  const custTemplate = validatePhoneTemplateFile(
    readJson(path.join(specsDir, `${customerName}.phone-template.json`)),
    custBusiness,
  );
  console.log(`PASS: ${customerName}.phone-template.json passes phone-template.schema.json`);

  if (custTemplate.knowledge.length !== custBusiness.facts.length) {
    throw new Error(`${customerName} template knowledge length does not match business facts length.`);
  }
  for (let i = 0; i < custBusiness.facts.length; i += 1) {
    if (
      custTemplate.knowledge[i].title !== custBusiness.facts[i].title ||
      custTemplate.knowledge[i].text !== custBusiness.facts[i].text
    ) {
      throw new Error(`${customerName} knowledge item ${i} does not match business fact word-for-word.`);
    }
  }
  console.log(`PASS: All ${custBusiness.facts.length} ${customerName} knowledge items match business facts word-for-word`);

  const derived = deriveReceptionistTemplate(custTemplate);
  validateReceptionistTemplate(derived);
  console.log(`PASS: ${customerName}.phone-template.json derives a valid Receptionist Template`);
}

const reportExample = readJson(path.join(specsDir, 'phone-report.example.json'));
if (!validatePhoneReportSchema(reportExample)) {
  console.error('phone-report.example.json failed schema:', formatAjvErrors(validatePhoneReportSchema.errors));
  process.exit(1);
}
console.log('PASS: phone-report.example.json passes phone-report.schema.json');
