import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function setupOpenApi(app: INestApplication, environment = process.env.NODE_ENV) {
  if (environment !== 'development' && environment !== 'test') return;

  const config = new DocumentBuilder()
    .setTitle('FactCheck Live')
    .addBearerAuth()
    .setVersion('1.0.0')
    .setDescription(
      'Product APIs use a major version in the path. Health and development fixtures are unversioned. ' +
      'Audio uses a separate WebSocket at /v1/audio with bearer authentication and 16 kHz mono PCM16 LE frames.',
    )
    .build();

  SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, config), {
    jsonDocumentUrl: '/openapi.json',
    raw: ['json'],
  });
}
