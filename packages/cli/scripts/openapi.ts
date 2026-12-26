// Writes docs/openapi.yaml from the server's route definitions: `npm run openapi`.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { API_DOCUMENT, ASYNC_API_DOCUMENT, apiDocumentYaml, asyncApiDocumentYaml } from '../src/api-document.ts';
import { CLIENT_SCHEMA, clientSchemaTs } from './client-schema.ts';

const at = (rel: string) => fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
const openapi = await apiDocumentYaml();
writeFileSync(at(API_DOCUMENT), openapi);
writeFileSync(at(ASYNC_API_DOCUMENT), await asyncApiDocumentYaml());
writeFileSync(at(CLIENT_SCHEMA), await clientSchemaTs(openapi));
console.log(`wrote ${API_DOCUMENT}, ${ASYNC_API_DOCUMENT} and ${CLIENT_SCHEMA}`);
