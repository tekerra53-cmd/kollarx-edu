import Fastify from 'fastify';
import { buildApp } from './portal-app.js';

export default await buildApp(Fastify);