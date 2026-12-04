const CANONICAL_HOST = 'kollrax-edu.tekerra53.workers.dev';

export default {
  fetch(request) {
    const destination = new URL(request.url);
    destination.protocol = 'https:';
    destination.hostname = CANONICAL_HOST;
    destination.port = '';
    return Response.redirect(destination.toString(), 301);
  },
};
